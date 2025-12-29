/**
 * ProcessManager - Cross-platform process lifecycle management
 *
 * Solves the orphan process problem on Windows and Unix:
 * - Windows: process.kill() doesn't kill child processes
 * - Unix: SIGTERM/SIGKILL only kill the target process, not children
 *
 * SOLUTION:
 * - Windows: Use `taskkill /F /T /PID <pid>` to kill process tree
 * - Unix: Use `kill -TERM -<pgid>` for process group, fallback to tree-kill
 *
 * @see https://nodejs.org/api/child_process.html#subprocesskillsignal
 */

import { ChildProcess, exec } from 'child_process';
import { EventEmitter } from 'events';

/**
 * Information about a tracked process
 */
export interface TrackedProcess {
  /** Process ID */
  pid: number;
  /** Descriptive label for logging */
  label: string;
  /** Child process handle (if available) */
  process?: ChildProcess;
  /** Timestamp when process was started */
  startTime: number;
  /** Whether process is still alive */
  alive: boolean;
}

/**
 * Options for process termination
 */
export interface KillOptions {
  /** Timeout before escalating to force kill (ms) */
  gracePeriodMs?: number;
  /** Force kill immediately without grace period */
  force?: boolean;
}

/**
 * ProcessManager singleton for tracking and killing processes
 *
 * Usage:
 * ```typescript
 * const pm = ProcessManager.getInstance();
 *
 * // Track a spawned process
 * const child = spawn('python', ['script.py']);
 * pm.track(child.pid, 'python-executor', child);
 *
 * // Kill with grace period
 * await pm.kill(child.pid, { gracePeriodMs: 2000 });
 *
 * // Force kill immediately
 * await pm.kill(child.pid, { force: true });
 *
 * // Cleanup all on shutdown
 * await pm.killAll({ gracePeriodMs: 5000 });
 * ```
 */
export class ProcessManager extends EventEmitter {
  private static instance: ProcessManager | null = null;
  private processes: Map<number, TrackedProcess> = new Map();
  private isWindows: boolean;

  private constructor() {
    super();
    this.isWindows = process.platform === 'win32';
  }

  /**
   * Get singleton instance
   */
  static getInstance(): ProcessManager {
    if (!ProcessManager.instance) {
      ProcessManager.instance = new ProcessManager();
    }
    return ProcessManager.instance;
  }

  /**
   * Reset singleton (for testing only)
   */
  static resetInstance(): void {
    if (ProcessManager.instance) {
      ProcessManager.instance.removeAllListeners();
      ProcessManager.instance.processes.clear();
    }
    ProcessManager.instance = null;
  }

  /**
   * Track a spawned process
   *
   * @param pid - Process ID to track
   * @param label - Descriptive label for logging
   * @param childProcess - Optional ChildProcess handle
   */
  track(pid: number, label: string, childProcess?: ChildProcess): void {
    if (!pid || pid <= 0) {
      console.error(`[ProcessManager] Invalid PID: ${pid}`);
      return;
    }

    const tracked: TrackedProcess = {
      pid,
      label,
      process: childProcess,
      startTime: Date.now(),
      alive: true,
    };

    this.processes.set(pid, tracked);

    // Listen for natural exit if we have the ChildProcess handle
    if (childProcess) {
      childProcess.once('exit', (code, signal) => {
        const proc = this.processes.get(pid);
        if (proc) {
          proc.alive = false;
          this.emit('exit', { pid, label, code, signal });
        }
      });

      childProcess.once('error', (error) => {
        console.error(`[ProcessManager] Process ${label} (PID ${pid}) error:`, error.message);
        const proc = this.processes.get(pid);
        if (proc) {
          proc.alive = false;
        }
      });
    }

    console.error(`[ProcessManager] Tracking ${label} (PID ${pid})`);
  }

  /**
   * Untrack a process (after successful cleanup)
   */
  untrack(pid: number): void {
    this.processes.delete(pid);
  }

  /**
   * Check if a process is still alive
   */
  isAlive(pid: number): boolean {
    try {
      // Signal 0 tests existence without killing
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Kill a single process and its children
   *
   * @param pid - Process ID to kill
   * @param options - Kill options
   * @returns true if process was killed, false if not found or already dead
   */
  async kill(pid: number, options: KillOptions = {}): Promise<boolean> {
    const { gracePeriodMs = 2000, force = false } = options;

    const tracked = this.processes.get(pid);
    const label = tracked?.label ?? `unknown`;

    // Check if already dead
    if (!this.isAlive(pid)) {
      console.error(`[ProcessManager] ${label} (PID ${pid}) already dead`);
      this.untrack(pid);
      return true;
    }

    try {
      if (force) {
        // Force kill immediately
        await this.forceKillTree(pid, label);
      } else {
        // Try graceful shutdown first
        await this.gracefulKillTree(pid, label, gracePeriodMs);
      }

      this.untrack(pid);
      return true;
    } catch (error) {
      console.error(`[ProcessManager] Failed to kill ${label} (PID ${pid}):`, error);
      return false;
    }
  }

  /**
   * Graceful kill with escalation to force kill
   */
  private async gracefulKillTree(pid: number, label: string, gracePeriodMs: number): Promise<void> {
    // Step 1: Try graceful termination
    if (this.isWindows) {
      // Windows: No graceful option for taskkill, skip to force
      // Could use WM_CLOSE but that's complex and unreliable
      await this.forceKillTree(pid, label);
      return;
    }

    // Unix: Send SIGTERM to process group
    try {
      // Try to kill process group (negative PID)
      process.kill(-pid, 'SIGTERM');
      console.error(`[ProcessManager] Sent SIGTERM to process group ${label} (PGID ${pid})`);
    } catch {
      // If process group kill fails, try individual process
      try {
        process.kill(pid, 'SIGTERM');
        console.error(`[ProcessManager] Sent SIGTERM to ${label} (PID ${pid})`);
      } catch (e) {
        // Already dead
        return;
      }
    }

    // Step 2: Wait for graceful shutdown
    const deadline = Date.now() + gracePeriodMs;
    while (Date.now() < deadline && this.isAlive(pid)) {
      await this.sleep(100);
    }

    // Step 3: Check if still alive, force kill if needed
    if (this.isAlive(pid)) {
      console.error(`[ProcessManager] ${label} (PID ${pid}) didn't exit gracefully, force killing...`);
      await this.forceKillTree(pid, label);
    } else {
      console.error(`[ProcessManager] ${label} (PID ${pid}) exited gracefully`);
    }
  }

  /**
   * Force kill process and all children (platform-specific)
   */
  private async forceKillTree(pid: number, label: string): Promise<void> {
    if (this.isWindows) {
      await this.windowsKillTree(pid, label);
    } else {
      await this.unixKillTree(pid, label);
    }
  }

  /**
   * Windows: Use taskkill to kill process tree
   *
   * taskkill /F /T /PID <pid>
   * - /F = Force
   * - /T = Tree (kill children)
   * - /PID = Process ID
   */
  private async windowsKillTree(pid: number, label: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const cmd = `taskkill /F /T /PID ${pid}`;

      exec(cmd, { timeout: 5000 }, (error, stdout, stderr) => {
        if (error) {
          // Check if process was already terminated
          if (stderr?.includes('not found') || stderr?.includes('Access is denied')) {
            console.error(`[ProcessManager] ${label} (PID ${pid}) already terminated or access denied`);
            resolve();
            return;
          }
          // Non-fatal: process might already be dead
          console.error(`[ProcessManager] taskkill warning for ${label}:`, error.message);
        }

        console.error(`[ProcessManager] Force killed ${label} (PID ${pid}) with taskkill /F /T`);
        resolve();
      });
    });
  }

  /**
   * Unix: Use SIGKILL on process group or individual process
   */
  private async unixKillTree(pid: number, label: string): Promise<void> {
    // Try to kill process group first
    try {
      process.kill(-pid, 'SIGKILL');
      console.error(`[ProcessManager] Sent SIGKILL to process group ${label} (PGID ${pid})`);
      return;
    } catch {
      // Process group kill failed, try individual
    }

    // Fallback: kill individual process
    try {
      process.kill(pid, 'SIGKILL');
      console.error(`[ProcessManager] Sent SIGKILL to ${label} (PID ${pid})`);
    } catch (e) {
      // Already dead, that's fine
    }
  }

  /**
   * Kill all tracked processes
   *
   * @param options - Kill options (applied to each process)
   */
  async killAll(options: KillOptions = {}): Promise<void> {
    const pids = Array.from(this.processes.keys());

    if (pids.length === 0) {
      console.error('[ProcessManager] No processes to kill');
      return;
    }

    console.error(`[ProcessManager] Killing ${pids.length} tracked processes...`);

    // Kill all processes in parallel
    const results = await Promise.allSettled(
      pids.map((pid) => this.kill(pid, options))
    );

    // Report results
    const succeeded = results.filter((r) => r.status === 'fulfilled' && r.value).length;
    const failed = results.length - succeeded;

    if (failed > 0) {
      console.error(`[ProcessManager] ${succeeded}/${pids.length} processes killed, ${failed} failed`);
    } else {
      console.error(`[ProcessManager] All ${succeeded} processes killed successfully`);
    }
  }

  /**
   * Get all tracked processes
   */
  getTrackedProcesses(): TrackedProcess[] {
    return Array.from(this.processes.values());
  }

  /**
   * Get count of tracked processes
   */
  getProcessCount(): number {
    return this.processes.size;
  }

  /**
   * Get count of alive tracked processes
   */
  getAliveCount(): number {
    let count = 0;
    for (const proc of this.processes.values()) {
      if (proc.alive && this.isAlive(proc.pid)) {
        count++;
      }
    }
    return count;
  }

  /**
   * Find and kill orphan processes by label pattern
   *
   * Useful for cleaning up processes that weren't tracked properly
   * (e.g., Deno or Python processes from previous runs)
   */
  async killOrphansByLabel(pattern: RegExp): Promise<number> {
    let killed = 0;

    for (const [pid, proc] of this.processes.entries()) {
      if (pattern.test(proc.label) && !this.isAlive(pid)) {
        this.untrack(pid);
      } else if (pattern.test(proc.label) && this.isAlive(pid)) {
        const success = await this.kill(pid, { force: true });
        if (success) killed++;
      }
    }

    return killed;
  }

  /**
   * Helper: sleep for specified duration
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * Convenience function to get ProcessManager instance
 */
export function getProcessManager(): ProcessManager {
  return ProcessManager.getInstance();
}
