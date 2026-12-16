/**
 * `LocalProcessSandbox` — the implementation that isolates nothing.
 *
 * It exists so the `Sandbox` seam (ADR 0038) can land with no behaviour
 * change at all, and so every state between here and a real kernel boundary
 * has a name that does not sound like one. A repository command running under
 * it executes as the runner process, on the runner's filesystem, in the
 * runner's network position — exactly as it did before the seam existed. The
 * only thing standing between it and the platform's secrets is
 * `buildChildEnv` (ADR 0037), which is a process-level control and not a
 * boundary.
 *
 * `kind` and `isolation` are carried into the run's evidence for that reason.
 */
import { spawn } from 'node:child_process';

import { buildChildEnv } from './child-env.js';
import type { Sandbox, SandboxExecOptions, SandboxExecResult } from './types.js';

export class LocalProcessSandbox implements Sandbox {
  readonly kind = 'local-process';
  // Every clause here is a claim a reader downstream will rely on, so each one
  // names what it does *and* what it leaves open. The middle clause is the one
  // #278 added: withholding secrets from the child's environment was true and
  // insufficient, because the child could read the parent's environ block out
  // of /proc instead. Blanking that block closes the read; it does not close
  // the process memory behind it, and saying only the first half would be
  // exactly the absence-rendered-as-completeness this platform exists to catch.
  readonly isolation =
    'None. Repository commands run as the runner process, on its filesystem and in its network position. ' +
    'Platform secrets are withheld from the child environment (ADR 0037) and blanked in the runner process\'s own ' +
    '/proc-readable environ block (ADR 0053), but remain reachable to a same-uid child through process memory. ' +
    'Nothing else is isolated.';

  exec(argv: readonly string[], options: SandboxExecOptions): Promise<SandboxExecResult> {
    const [command, ...rest] = argv;
    return new Promise<SandboxExecResult>((resolvePromise) => {
      const child = spawn(command ?? '', rest, {
        cwd: options.cwd,
        env: buildChildEnv(options.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let combined = '';
      let settled = false;
      let timedOut = false;

      const { maxBytes, captureMode = 'exact', killOnCeiling = false } = options;
      // 'exact' takes only what is still owed; 'soft' takes the whole chunk
      // while the buffer is under the ceiling. The difference matters where
      // the text is truncated again afterwards by something that keeps both
      // ends — see CaptureMode.
      const take = (buffer: string, chunk: string): string => {
        if (maxBytes === undefined) return buffer + chunk;
        if (buffer.length >= maxBytes) return buffer;
        return captureMode === 'exact' ? buffer + chunk.slice(0, maxBytes - buffer.length) : buffer + chunk;
      };
      // The combined buffer's ceiling is the sum of the two streams', so a
      // command that fills only stdout still gets its whole allowance.
      const combinedCap = maxBytes === undefined ? undefined : maxBytes * 2;
      const takeCombined = (chunk: string): string => {
        if (combinedCap === undefined) return combined + chunk;
        if (combined.length >= combinedCap) return combined;
        return captureMode === 'exact' ? combined + chunk.slice(0, combinedCap - combined.length) : combined + chunk;
      };

      // Once both streams are past the ceiling there is nothing more worth
      // reading. Whether to act on that is the caller's choice -- see
      // `SandboxExecOptions.killOnCeiling`. SIGTERM rather than SIGKILL: the
      // command is being stopped at a limit, not for misbehaving, and a
      // well-written CLI may want to flush.
      const stopIfCapped = (): void => {
        if (!killOnCeiling || maxBytes === undefined || settled) return;
        if (stdout.length >= maxBytes && stderr.length >= maxBytes) child.kill('SIGTERM');
      };

      const settle = (exitCode: number, spawnError?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({
          stdout,
          stderr,
          combined,
          exitCode,
          timedOut,
          ...(spawnError === undefined ? {} : { spawnError }),
        });
      };

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        child.kill('SIGKILL');
        // Settled here rather than waiting for `close`: a child that ignores
        // the signal, or whose own children hold the pipes open, would
        // otherwise keep the caller waiting past its own ceiling.
        settle(-1);
      }, options.timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout = take(stdout, chunk);
        combined = takeCombined(chunk);
        stopIfCapped();
      });
      child.stderr.on('data', (chunk: string) => {
        stderr = take(stderr, chunk);
        combined = takeCombined(chunk);
        stopIfCapped();
      });
      child.on('error', (error) => {
        settle(-1, error);
      });
      // `close` rather than `exit`: the streams must be drained before the
      // captured text is read, or a fast-exiting command loses its last chunk.
      child.on('close', (code) => {
        // `code` is null when the child died on a signal rather than exiting.
        // -1 rather than 0, because the two are not the same event and the
        // callers disagree about what to do with it: `Bash` reports -1 to the
        // model, `run_command` maps it to a clean exit because the signal it
        // sees is its own capture ceiling. Collapsing it to 0 here would have
        // taken that choice away from both.
        settle(code ?? -1);
      });
    });
  }

  destroy(): Promise<void> {
    // Nothing is held. The interface requires teardown on every exit path,
    // and for this implementation that is honestly a no-op rather than a
    // stub waiting to be filled in.
    return Promise.resolve();
  }
}
