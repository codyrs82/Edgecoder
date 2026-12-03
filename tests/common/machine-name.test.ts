import { describe, expect, it } from "vitest";
import { computerName, isPlaceholderMachineName, pickMachineName } from "../../src/common/machine-name.js";

describe("machine names", () => {
  it("recognises generated and placeholder labels", () => {
    for (const n of ["mac-example.local", "mac-example", "EXAMPLE-host", "localhost", "", "  ", "unknown"]) expect(isPlaceholderMachineName(n)).toBe(true);
    for (const n of ["Codys-Mac-Studio-2", "MAW-MB-02", "Cody's Mac Studio", "gpu-box"]) expect(isPlaceholderMachineName(n)).toBe(false);
  });

  it("uses the computer's real name when the host name is a placeholder; a set name always wins", () => {
    expect(pickMachineName({ host: "mac-example.local", computer: "Codys-Mac-Studio-2" })).toBe("Codys-Mac-Studio-2");
    expect(pickMachineName({ host: "MAW-MB-02.local", computer: "Something else" })).toBe("MAW-MB-02");
    expect(pickMachineName({ host: "mac-example.local", computer: null })).toBe("mac-example");
    expect(pickMachineName({ setName: "Studio", host: "mac-example.local", computer: "Codys-Mac-Studio-2" })).toBe("Studio");
  });

  it("reads macOS ComputerName, then LocalHostName, skipping placeholders", () => {
    const run = (values: Record<string, string>) => (_cmd: string, args: string[]) => {
      const v = values[args[1]];
      if (v === undefined) throw new Error("not set");
      return `${v}\n`;
    };
    expect(computerName("darwin", run({ ComputerName: "Cody's Mac Studio", LocalHostName: "Codys-Mac-Studio-2" }))).toBe("Cody's Mac Studio");
    expect(computerName("darwin", run({ ComputerName: "mac-example", LocalHostName: "Codys-Mac-Studio-2" }))).toBe("Codys-Mac-Studio-2");
    expect(computerName("darwin", run({}))).toBeNull();
    expect(computerName("win32", run({}), { COMPUTERNAME: "DESKTOP-1" })).toBe("DESKTOP-1");
  });
});
