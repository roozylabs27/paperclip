import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ read: vi.fn(), link: vi.fn(), sysctl: vi.fn(), selfBirth: vi.fn() }));
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>(),
  readFileSync: state.read, readlinkSync: state.link }));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), hostname: () => "same-host" }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), execFileSync: state.sysctl }));
vi.mock("./hot-restart.js", () => ({ readProcessStartedAt: state.selfBirth }));
vi.mock("./native-runtime/native-workspace-platform-proof.js", () => ({ currentWorkspaceWorker: () => null }));

const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const firstBoot = "00000000-0000-4000-8000-000000000001";
const secondBoot = "00000000-0000-4000-8000-000000000002";
function platform(value: string) { Object.defineProperty(process, "platform", { ...descriptor, value }); }
async function fresh() { vi.resetModules(); return import("./controller-process-identity.js"); }

beforeEach(() => {
  vi.resetAllMocks();
  state.read.mockReturnValue(firstBoot + "\n"); state.link.mockReturnValue("pid:[42]");
  state.sysctl.mockReturnValue(firstBoot.toUpperCase() + "\n");
  state.selfBirth.mockResolvedValue("2026-11-07T00:00:00.000Z");
});
afterEach(() => { Object.defineProperty(process, "platform", descriptor); vi.restoreAllMocks(); });

describe("controller process-space identity", () => {
  it("keeps Linux boot and PID-namespace isolation without launching a command", async () => {
    platform("linux");
    const original = await (await fresh()).currentControllerProcess();
    expect(original.hostHash).toMatch(/^[0-9a-f]{32}$/);
    expect(state.read).toHaveBeenCalledWith("/proc/sys/kernel/random/boot_id", "utf8");
    expect(state.link).toHaveBeenCalledWith("/proc/self/ns/pid");
    expect(state.sysctl).not.toHaveBeenCalled();
    state.link.mockReturnValue("pid:[43]");
    expect((await (await fresh()).currentControllerProcess()).hostHash).not.toBe(original.hostHash);
    state.link.mockReturnValue("pid:[42]"); state.read.mockReturnValue(secondBoot);
    expect((await (await fresh()).currentControllerProcess()).hostHash).not.toBe(original.hostHash);
  });

  it("uses Darwin kernel boot UUID once per module, never a rounded clock identity", async () => {
    platform("darwin");
    const owner = await fresh();
    const first = await owner.currentControllerProcess();
    expect(first.hostHash).toMatch(/^[0-9a-f]{32}$/);
    expect(state.sysctl).toHaveBeenCalledExactlyOnceWith("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"],
      { encoding: "utf8", timeout: 1_500, maxBuffer: 4_096, windowsHide: true });
    expect(state.read).not.toHaveBeenCalled(); expect(state.link).not.toHaveBeenCalled();
    state.sysctl.mockReturnValue(secondBoot);
    expect((await owner.currentControllerProcess()).hostHash).toBe(first.hostHash);
    expect(state.sysctl).toHaveBeenCalledTimes(1);
    expect((await (await fresh()).currentControllerProcess()).hostHash).not.toBe(first.hostHash);
    expect(state.sysctl).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(first)).not.toContain(firstBoot);
    // Old weak/foreign receipts retain their original deadline: no local probe.
    const kill = vi.spyOn(process, "kill");
    expect(await owner.controllerProcessExited({ bootId: "old", pid: 2_000_000_001,
      hostHash: "old-rounded-clock-hash", processStartedAt: null })).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it("uses Windows MachineGuid and kernel boot time once per module, with CIM fallback", async () => {
    platform("win32");
    const winGuid = firstBoot;
    const secondGuid = secondBoot;
    const firstBootTime = "2026-11-18T03:01:29.5000000Z";
    const secondBootTime = "2026-11-18T04:15:00.1230000Z";
    const mockWinCommands = (guid: string, boot: string, mode: "wevtutil" | "powershell" | "pwsh" = "wevtutil") => {
      state.sysctl.mockImplementation((cmd: string) => {
        if (cmd === "reg.exe") {
          return `HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    ${guid.toUpperCase()}\r\n`;
        }
        if (cmd === "wevtutil.exe") {
          if (mode !== "wevtutil") throw new Error("event log unavailable");
          return `<Event><EventData><Data Name='StartTime'>${boot}</Data></EventData></Event>`;
        }
        if (cmd === "powershell.exe" && mode === "pwsh") throw new Error("powershell unavailable");
        if (cmd === "powershell.exe" || cmd === "pwsh.exe") return `${boot}\r\n`;
        throw new Error(`unexpected command: ${cmd}`);
      });
    };

    mockWinCommands(winGuid, firstBootTime, "wevtutil");
    const owner = await fresh();
    const first = await owner.currentControllerProcess();
    expect(first.hostHash).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(first)).not.toContain(winGuid);
    expect(state.sysctl).toHaveBeenCalledTimes(2);
    // Cached per module even if subsequent command output would change.
    mockWinCommands(secondGuid, secondBootTime, "wevtutil");
    expect((await owner.currentControllerProcess()).hostHash).toBe(first.hostHash);
    expect(state.sysctl).toHaveBeenCalledTimes(2);

    // Fallback to powershell.exe or pwsh.exe yields the identical canonical hash.
    mockWinCommands(winGuid, firstBootTime, "powershell");
    expect((await (await fresh()).currentControllerProcess()).hostHash).toBe(first.hostHash);
    mockWinCommands(winGuid, firstBootTime, "pwsh");
    expect((await (await fresh()).currentControllerProcess()).hostHash).toBe(first.hostHash);

    // Different boot time or different MachineGuid produces a distinct hash.
    mockWinCommands(winGuid, secondBootTime, "wevtutil");
    expect((await (await fresh()).currentControllerProcess()).hostHash).not.toBe(first.hostHash);
    mockWinCommands(secondGuid, firstBootTime, "wevtutil");
    expect((await (await fresh()).currentControllerProcess()).hostHash).not.toBe(first.hostHash);
  });

  it.each(["missing-guid", "malformed-guid", "unreadable-boot", "malformed-boot"] as const)(
    "fails closed on Windows when %s",
    async mode => {
      platform("win32");
      state.sysctl.mockImplementation((cmd: string) => {
        if (cmd === "reg.exe") {
          if (mode === "missing-guid") throw new Error("reg failed");
          if (mode === "malformed-guid") return "MachineGuid REG_SZ not-a-uuid";
          return `MachineGuid    REG_SZ    ${firstBoot}`;
        }
        if (mode === "unreadable-boot") throw new Error("boot time unavailable");
        if (mode === "malformed-boot") return "not-a-timestamp";
        return "";
      });
      const owner = await fresh();
      expect((await owner.currentControllerProcess()).hostHash).toBe("unknown");
    },
  );

  it.each(["unreadable", "malformed", "unsupported"] as const)("fails closed without an owner PID probe for %s identity", async mode => {
    platform(mode === "unsupported" ? "freebsd" : "darwin");
    if (mode === "unreadable") state.sysctl.mockImplementation(() => { throw new Error("sysctl unavailable"); });
    if (mode === "malformed") state.sysctl.mockReturnValue("not-a-kernel-uuid");
    const owner = await fresh();
    expect((await owner.currentControllerProcess()).hostHash).toBe("unknown");
    const kill = vi.spyOn(process, "kill");
    expect(await owner.controllerProcessExited({ bootId: "old", pid: 2_000_000_001,
      hostHash: "unknown", processStartedAt: null })).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    if (mode === "unsupported") expect(state.sysctl).not.toHaveBeenCalled();
  });
});
