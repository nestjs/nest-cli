/**
 * Watch-mode notifications that `nest start` uses, next to `onSuccess`, to
 * restart the app only from a clean build when `restartDelay` is set.
 */
export interface WatchRestartHooks {
  /**
   * A rebuild started or failed, so the output is not (yet) a clean build:
   * a restart scheduled by an earlier successful build must not run.
   */
  onBuildInvalidated?: () => void;
  /**
   * The user asked for a restart (`rs`): the next successful build restarts
   * the app straight away instead of waiting out `restartDelay`.
   */
  onManualRestart?: () => void;
}
