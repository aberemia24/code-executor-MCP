/**
 * Tests for ProcessManager - cross-platform process lifecycle management
 *
 * Tests verify:
 * 1. Process tracking and untracking
 * 2. Platform-specific process killing
 * 3. Graceful shutdown with escalation
 * 4. killAll() for batch cleanup
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProcessManager, getProcessManager } from '../../src/services/process-manager.js';
import { spawn } from 'child_process';

describe('ProcessManager', () => {
  beforeEach(() => {
    // Reset singleton for clean test state
    ProcessManager.resetInstance();
  });

  afterEach(async () => {
    // Clean up any tracked processes
    const pm = getProcessManager();
    await pm.killAll({ force: true });
    ProcessManager.resetInstance();
  });

  describe('singleton', () => {
    it('should return same instance on multiple calls', () => {
      const pm1 = ProcessManager.getInstance();
      const pm2 = ProcessManager.getInstance();
      expect(pm1).toBe(pm2);
    });

    it('should return same instance from helper function', () => {
      const pm1 = ProcessManager.getInstance();
      const pm2 = getProcessManager();
      expect(pm1).toBe(pm2);
    });

    it('should create new instance after reset', () => {
      const pm1 = ProcessManager.getInstance();
      ProcessManager.resetInstance();
      const pm2 = ProcessManager.getInstance();
      expect(pm1).not.toBe(pm2);
    });
  });

  describe('track()', () => {
    it('should track process with valid PID', () => {
      const pm = getProcessManager();
      pm.track(12345, 'test-process');
      expect(pm.getProcessCount()).toBe(1);
    });

    it('should not track invalid PID', () => {
      const pm = getProcessManager();
      pm.track(0, 'test-process');
      pm.track(-1, 'test-process-2');
      expect(pm.getProcessCount()).toBe(0);
    });

    it('should track multiple processes', () => {
      const pm = getProcessManager();
      pm.track(12345, 'process-1');
      pm.track(12346, 'process-2');
      pm.track(12347, 'process-3');
      expect(pm.getProcessCount()).toBe(3);
    });
  });

  describe('untrack()', () => {
    it('should remove tracked process', () => {
      const pm = getProcessManager();
      pm.track(12345, 'test-process');
      expect(pm.getProcessCount()).toBe(1);
      pm.untrack(12345);
      expect(pm.getProcessCount()).toBe(0);
    });

    it('should handle untracking non-existent PID', () => {
      const pm = getProcessManager();
      pm.untrack(99999); // Should not throw
      expect(pm.getProcessCount()).toBe(0);
    });
  });

  describe('isAlive()', () => {
    it('should return true for current process', () => {
      const pm = getProcessManager();
      expect(pm.isAlive(process.pid)).toBe(true);
    });

    it('should return false for non-existent PID', () => {
      const pm = getProcessManager();
      // Use a very high PID that's unlikely to exist
      expect(pm.isAlive(999999)).toBe(false);
    });
  });

  describe('kill()', () => {
    it('should return true for already dead process', async () => {
      const pm = getProcessManager();
      pm.track(999999, 'dead-process');
      const result = await pm.kill(999999);
      expect(result).toBe(true);
      expect(pm.getProcessCount()).toBe(0);
    });

    it('should kill a real spawned process', async () => {
      const pm = getProcessManager();

      // Spawn a simple process that sleeps
      const child = process.platform === 'win32'
        ? spawn('cmd', ['/c', 'ping -n 100 localhost > nul'], { detached: true })
        : spawn('sleep', ['100'], { detached: true });

      if (child.pid) {
        pm.track(child.pid, 'test-sleep', child);

        // Verify process is alive
        expect(pm.isAlive(child.pid)).toBe(true);

        // Kill it
        const result = await pm.kill(child.pid, { force: true });
        expect(result).toBe(true);

        // Give OS time to clean up
        await new Promise(resolve => setTimeout(resolve, 500));

        // Verify it's dead
        expect(pm.isAlive(child.pid)).toBe(false);
      }
    });

    it('should use grace period for graceful kill', async () => {
      const pm = getProcessManager();

      const child = process.platform === 'win32'
        ? spawn('cmd', ['/c', 'ping -n 100 localhost > nul'], { detached: true })
        : spawn('sleep', ['100'], { detached: true });

      if (child.pid) {
        pm.track(child.pid, 'test-graceful', child);

        const startTime = Date.now();
        await pm.kill(child.pid, { gracePeriodMs: 100 });
        const elapsed = Date.now() - startTime;

        // On Windows, graceful shutdown isn't supported so it goes straight to force kill
        // On Unix, it should wait for grace period
        if (process.platform !== 'win32') {
          expect(elapsed).toBeGreaterThanOrEqual(90); // Allow some tolerance
        }

        expect(pm.getProcessCount()).toBe(0);
      }
    });
  });

  describe('killAll()', () => {
    it('should kill all tracked processes', async () => {
      const pm = getProcessManager();

      // Spawn multiple processes
      const children = [];
      for (let i = 0; i < 3; i++) {
        const child = process.platform === 'win32'
          ? spawn('cmd', ['/c', 'ping -n 100 localhost > nul'], { detached: true })
          : spawn('sleep', ['100'], { detached: true });

        if (child.pid) {
          pm.track(child.pid, `test-process-${i}`, child);
          children.push(child);
        }
      }

      expect(pm.getProcessCount()).toBeGreaterThanOrEqual(1);

      // Kill all
      await pm.killAll({ force: true });

      // All should be cleaned up
      expect(pm.getProcessCount()).toBe(0);
    });

    it('should handle empty process list', async () => {
      const pm = getProcessManager();
      await pm.killAll(); // Should not throw
      expect(pm.getProcessCount()).toBe(0);
    });
  });

  describe('getTrackedProcesses()', () => {
    it('should return empty array when no processes tracked', () => {
      const pm = getProcessManager();
      expect(pm.getTrackedProcesses()).toEqual([]);
    });

    it('should return tracked process info', () => {
      const pm = getProcessManager();
      pm.track(12345, 'test-process');

      const processes = pm.getTrackedProcesses();
      expect(processes).toHaveLength(1);
      expect(processes[0]?.pid).toBe(12345);
      expect(processes[0]?.label).toBe('test-process');
      expect(processes[0]?.alive).toBe(true);
    });
  });

  describe('getAliveCount()', () => {
    it('should return 0 when no processes tracked', () => {
      const pm = getProcessManager();
      expect(pm.getAliveCount()).toBe(0);
    });

    it('should count alive processes correctly', async () => {
      const pm = getProcessManager();

      // Spawn a real process to count
      const child = process.platform === 'win32'
        ? spawn('cmd', ['/c', 'ping -n 100 localhost > nul'], { detached: true })
        : spawn('sleep', ['100'], { detached: true });

      if (child.pid) {
        pm.track(child.pid, 'alive-process', child);
        expect(pm.getAliveCount()).toBe(1);

        // Track dead process
        pm.track(999999, 'dead-process');

        // Only the real process should be alive
        expect(pm.getAliveCount()).toBe(1);

        // Clean up
        await pm.kill(child.pid, { force: true });
      }
    });
  });

  describe('event emission', () => {
    it('should emit exit event when tracked ChildProcess exits', async () => {
      const pm = getProcessManager();

      // Spawn a quick process
      const child = process.platform === 'win32'
        ? spawn('cmd', ['/c', 'echo hello'])
        : spawn('echo', ['hello']);

      const exitPromise = new Promise<void>((resolve, reject) => {
        // Set timeout to prevent hanging
        const timeout = setTimeout(() => {
          reject(new Error('Exit event not emitted within timeout'));
        }, 5000);

        pm.once('exit', (data) => {
          clearTimeout(timeout);
          expect(data.pid).toBe(child.pid);
          expect(data.label).toBe('test-echo');
          resolve();
        });
      });

      if (child.pid) {
        pm.track(child.pid, 'test-echo', child);
      }

      // Wait for process to exit naturally (with timeout)
      await exitPromise;
    }, 10000); // Test timeout of 10 seconds
  });
});
