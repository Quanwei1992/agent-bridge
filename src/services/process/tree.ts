import { type ChildProcess, spawn } from "node:child_process";

function killWindowsTree(pid: number, child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process may already be gone.
      }
      finish();
    }, 3_000);
    timer.unref();

    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already be gone.
        }
        finish();
      });
      killer.once("close", finish);
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process may already be gone.
      }
      finish();
    }
  });
}

/**
 * Terminates a child process and its descendants. Windows uses `taskkill /T`
 * (fixed arguments, no shell); POSIX uses the detached process group.
 */
export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;

  if (process.platform === "win32") {
    await killWindowsTree(pid, child);
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already be gone.
    }
  }
}
