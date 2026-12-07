import {
  CATALOG_VERIFIED_AT,
  catalogAgeDays,
  deriveMasterKey,
  isCatalogStale,
} from "@costgrid/core";
import {
  AccountsRepository,
  AlertsRepository,
  Analytics,
  Anchors,
  CostGridRepository,
  ImportsRepository,
  KeyFactsRepository,
  AuditLog,
  ControlRepository,
  openDatabase,
  Retention,
  rotateBackup,
  SourcesRepository,
} from "@costgrid/db";
import type { FastifyInstance } from "fastify";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AlertNotice } from "./alerts.js";
import { AnchorSender } from "./anchor-sender.js";
import type { GatewayConfig } from "./config.js";
import { AdminKeySync } from "./connect-sync.js";
import { KeyControl } from "./key-control.js";
import { loadFingerprintKey } from "./fingerprint-key.js";
import type { SecretStore } from "./secret-store.js";
import { reviewQuickWins } from "./quick-win-review.js";
import { reviewTrials } from "./trial-review.js";
import { runSelfChecks } from "./self-check.js";
import { loadLocalLabeller } from "./task-labeller.js";
import { alerterOf, assertToolPoliciesEnforceable, createServer, deferredOf, metricsOf, readsOf, routingCacheOf } from "./server.js";

/** How often stored admin keys are used to bring imported usage up to date. */
const ADMIN_KEY_SYNC_MS = 6 * 60 * 60 * 1000;
/** Organisations with a monthly cap are synced and checked this often instead. */
const CAP_CHECK_MS = 60 * 60 * 1000;

/**
 * Bring the gateway up from a resolved configuration.
 *
 * Shared by the command line (`main.ts`, which adds signal handling) and the
 * desktop app, which runs the gateway inside its own process and hands it a
 * master key from the operating system's secure storage rather than from the
 * environment. Everything that happens at boot happens here, once, so the two
 * cannot drift.
 *
 * In `allowAnonymous` mode (the single-operator / self-hosted case) a `local`
 * tenant is created on first boot so there is somewhere to attribute spend
 * without an onboarding step.
 */
export interface RunningGateway {
  readonly app: FastifyInstance;
  /** The address browsers and clients reach it at. */
  readonly url: string;
  close(): Promise<void>;
}

export interface StartOptions {
  /** Called for each new alert, so the desktop app can show a notification. */
  readonly onAlert?: (notice: AlertNotice) => void;
  /**
   * The operating system's keychain, from the desktop app. With one, admin
   * keys can be kept and are synced in the background; without (the command
   * line, a server), a key is used once and dropped.
   */
  readonly secretStore?: SecretStore | undefined;
}

export async function startGateway(
  config: GatewayConfig,
  options: StartOptions = {},
): Promise<RunningGateway> {
  if (config.desktop) {
    // Owner-only, folder and files both: the database holds the encrypted
    // provider keys. The folder alone would protect them today, but a file
    // that is world-readable the moment it is copied elsewhere is not the
    // default to ship.
    process.umask(0o077);
    mkdirSync(dirname(config.databasePath), { recursive: true, mode: 0o700 });
  }
  const db = openDatabase({ path: config.databasePath });
  const repository = new CostGridRepository(db);
  const analytics = new Analytics(db);
  const imports = new ImportsRepository(db);
  const masterKey =
    config.masterKeySecret === undefined ? undefined : deriveMasterKey(config.masterKeySecret);
  const accounts = masterKey === undefined ? undefined : new AccountsRepository(db, masterKey);
  const alerts = new AlertsRepository(db, masterKey);

  if (config.allowAnonymous && !repository.getTenant("local")) {
    repository.createTenant("Local", "local");
  }

  assertToolPoliciesEnforceable(config, repository);

  // Kept in the keychain where there is one, so the codes it makes can't be tested against offline.
  const fingerprintKey = await loadFingerprintKey({ secretStore: options.secretStore, masterKey });
  // The local task-labelling model, when its runtime is installed (task-labeller.ts).
  const local = config.localLabeller ? await loadLocalLabeller(join(dirname(config.databasePath), "models")) : {};
  const app = createServer({
    labeller: local.labeller,
    config,
    db,
    repository,
    analytics,
    accounts,
    imports,
    alerts,
    onAlert: options.onAlert,
    secretStore: options.secretStore,
    fingerprintKey,
  });
  const timers: NodeJS.Timeout[] = [];
  if (local.reason !== undefined) app.log.info(local.reason);

  // Expired rows can never authenticate anything; sweeping them keeps the
  // table from growing without bound in a long-lived deployment.
  const sweep = setInterval(() => {
    accounts?.purgeExpiredSessions();
    accounts?.sso.purgeExpiredRequests();
  }, 60 * 60 * 1000);
  sweep.unref();
  timers.push(sweep);

  // Retention runs daily rather than hourly: it deletes, and a deletion job
  // that runs often is a deletion job whose blast radius nobody watches. It
  // never touches the audit log, which only a person may remove.
  const retention = new Retention(db);
  const applyRetention = (): void => {
    try {
      for (const [tenant, result] of retention.purgeAll()) {
        app.log.info({ tenant, ...result }, "retention policy applied");
      }
    } catch (error) {
      // Never take the gateway down over housekeeping. A failed purge means
      // data is kept longer than asked, which is the safe direction to fail in.
      app.log.error({ err: error }, "retention policy could not be applied");
      metricsOf(app)?.jobFailed("retention");
    }
  };
  const purge = setInterval(applyRetention, 24 * 60 * 60 * 1000);
  purge.unref();
  timers.push(purge);

  // A daily copy beside the database, a week deep by default. Synchronous
  // (VACUUM INTO), so two runs can never overlap; a failure is logged and the
  // gateway carries on, since losing a backup must not stop the metering.
  if (config.databasePath !== ":memory:") {
    const backup = (): void => {
      try {
        const written = rotateBackup(db, config.backupDir, config.backupKeep);
        app.log.info({ backup: written, keep: config.backupKeep }, "database backed up");
      } catch (error) {
        app.log.error({ err: error, dir: config.backupDir }, "the daily database backup failed");
        metricsOf(app)?.jobFailed("backup");
      }
    };
    // A minute after start, not during it: copying a large database would
    // delay the gateway answering its first calls.
    const first = setTimeout(backup, 60_000);
    first.unref();
    timers.push(first);
    const backingUp = setInterval(backup, 24 * 60 * 60 * 1000);
    backingUp.unref();
    timers.push(backingUp);
  }

  // Switch back any quick win (lower reasoning, caching) that stopped paying:
  // every five minutes for a rise in failed calls, which is cheap to check,
  // and hourly for cost and jobs finished, measured on the read pool.
  let reviewTick = 0;
  const reviewing = setInterval(() => {
    const errorsOnly = reviewTick++ % 12 !== 0;
    // Hourly: rebuild per-request routing, and check predictions and the grader (self-check.ts).
    if (!errorsOnly) {
      try {
        runSelfChecks({ db, alerter: alerterOf(app) });
        routingCacheOf(app)?.invalidate();
      } catch (error) {
        app.log.error({ err: error }, "the routing self-check failed; the old routing table stands");
        metricsOf(app)?.jobFailed("self-check");
      }
    }
    // Trials and the switches they made (trial-review.ts), on the same rhythm.
    try {
      const changed = reviewTrials({ db, audit: accounts?.audit ?? new AuditLog(db), alerter: alerterOf(app) }, Date.now(), { errorsOnly });
      if (changed.length > 0) app.log.info({ changed }, "trials and switches reviewed");
    } catch (error) {
      app.log.error({ err: error }, "the trial review failed; nothing was changed");
      metricsOf(app)?.jobFailed("trial-review");
    }
    reviewQuickWins(
      {
        db,
        audit: accounts?.audit ?? new AuditLog(db),
        alerter: alerterOf(app),
        reads: readsOf(app),
      },
      Date.now(),
      { errorsOnly },
    )
      .then((switched) => {
        if (switched.length > 0) app.log.info({ switched }, "quick wins switched back to a dry run");
      })
      .catch((error: unknown) => {
        app.log.error({ err: error }, "the quick-win review failed; nothing was changed");
        metricsOf(app)?.jobFailed("quick-win-review");
      });
  }, 5 * 60 * 1000);
  reviewing.unref();
  timers.push(reviewing);

  // Every five minutes: ask the providers about unfinished batches and price
  // the finished ones at the batch rate. A sweep still running from the last
  // tick is skipped, so a provider that is not answering cannot stack these.
  const batching = setInterval(() => {
    deferredOf(app)
      ?.sweep()
      .catch((error: unknown) => {
        app.log.error({ err: error }, "the deferred-jobs sweep failed");
        metricsOf(app)?.jobFailed("deferred-sweep");
      });
  }, 5 * 60 * 1000);
  batching.unref();
  timers.push(batching);

  // Stored admin keys exist only where there is a keychain to keep them in.
  // Each run reminds owners of keys about to expire, then syncs the rest. A
  // failure is recorded against the key and logged without it.
  if (options.secretStore !== undefined) {
    const keySync = new AdminKeySync({
      imports,
      sources: new SourcesRepository(db),
      keyFacts: new KeyFactsRepository(db),
      secretStore: options.secretStore,
      alerter: alerterOf(app),
      audit: accounts?.audit,
      log: app.log,
    });
    const control = new ControlRepository(db);
    const keyControl = new KeyControl({
      db,
      audit: accounts?.audit ?? new AuditLog(db),
      secretStore: options.secretStore,
      alerter: alerterOf(app),
    });
    // Hourly: every key on every sixth run, and in between only the
    // organisations with a cap, whose usage is then checked against it.
    let tick = 0;
    const syncKeys = (): void => {
      const full = tick++ % (ADMIN_KEY_SYNC_MS / CAP_CHECK_MS) === 0;
      if (full) {
        try {
          keySync.remindExpiring();
        } catch (error) {
          app.log.error({ err: error }, "admin key expiry reminders could not be checked");
          metricsOf(app)?.jobFailed("expiry-reminders");
        }
      }
      const capped = new Set(control.tenantsWithCaps());
      if (!full && capped.size === 0) return;
      void keySync
        .syncAll(full ? undefined : capped)
        .then(() => keyControl.checkCaps())
        .catch((error: unknown) => {
          app.log.error({ err: error }, "the admin key sync or cap check failed");
          metricsOf(app)?.jobFailed("key-sync");
        });
    };
    syncKeys();
    const syncing = setInterval(syncKeys, CAP_CHECK_MS);
    syncing.unref();
    timers.push(syncing);
  }

  /*
   * Anchoring, when the operator has somewhere to send to.
   *
   * Off unless both a destination and a signing key are configured. Turning it
   * on by default would mean inventing a destination, and an anchor sent
   * nowhere is worse than none at all: it looks like the guarantee is in place.
   */
  if (config.anchorUrl !== undefined && config.anchorKey !== undefined) {
    const sender = new AnchorSender(new Anchors(db), {
      url: config.anchorUrl,
      privateKey: config.anchorKey,
      log: app.log,
    });
    const anchor = (): void => {
      void sender.run().catch((error: unknown) => {
        app.log.error({ err: error }, "the audit anchor run failed");
        metricsOf(app)?.jobFailed("anchor");
      });
    };
    anchor();
    const anchoring = setInterval(anchor, config.anchorIntervalMinutes * 60 * 1000);
    anchoring.unref();
    timers.push(anchoring);
    app.log.info(
      { every: `${config.anchorIntervalMinutes}m` },
      "anchoring the audit log to an external receiver",
    );
  } else if (config.hosted && !config.desktop) {
    // Not on a desktop install: there is no separate system to anchor to, and
    // one person on one laptop is not who an external audit trail serves.
    // Worth saying at boot rather than leaving somebody to discover during an
    // audit that the fingerprint was only ever on this machine.
    app.log.warn(
      "audit anchoring is off. The audit log can be checked here, but nothing outside this " +
        "host holds a copy of its fingerprint. Set COSTGRID_ANCHOR_URL and COSTGRID_ANCHOR_KEY.",
    );
  }

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (error) {
    for (const timer of timers) clearInterval(timer);
    db.close();
    throw error;
  }

  // Surfaced at boot as well as in the UI: an operator restarting the gateway
  // is the most likely person to act on it.
  if (isCatalogStale()) {
    app.log.warn(
      { verifiedAt: CATALOG_VERIFIED_AT, ageDays: catalogAgeDays() },
      "price catalog is stale — run `npm run verify-pricing`; costs may be billed at outdated rates",
    );
  }
  const url = `http://${config.host}:${config.port}`;
  if (config.desktop) {
    app.log.info(
      { database: config.databasePath, masterKey: config.masterKeySource },
      `CostGrid desktop gateway listening — open ${url}/console to set up this computer`,
    );
  } else {
    app.log.info(
      { database: config.databasePath, anonymous: config.allowAnonymous },
      `CostGrid gateway listening — point ANTHROPIC_BASE_URL at ${url}`,
    );
  }

  return {
    app,
    url,
    async close() {
      for (const timer of timers) clearInterval(timer);
      await app.close();
      db.close();
    },
  };
}
