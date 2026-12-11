/**
 * What the waker tells each worker it starts, through its environment: the
 * names both sides read (waker.ts sets them in `workerEnvFromWaker`, worker.ts
 * reads them).
 */

/** Set by the waker on every worker it starts: the waker runs this computer's host jobs. */
export const WAKER_HOSTS_ENV = "SYNAP_WAKER_HOSTS";

/** The computer's trusted folders as the pod said them (JSON list; `trustedFoldersFrom`, worker.ts). */
export const TRUSTED_FOLDERS_ENV = "SYNAP_TRUSTED_FOLDERS";
