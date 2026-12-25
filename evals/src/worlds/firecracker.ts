import { execFile } from "node:child_process";
import {
  copyFile,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type { World } from "../trial.js";
import { collect } from "./guest.js";

const exec = promisify(execFile);
export const firecracker: World = {
  name: "firecracker",
  async run(scenario, evidence) {
    const kernel = process.env.FIRECRACKER_KERNEL;
    const rootfs = process.env.FIRECRACKER_ROOTFS;
    if (!kernel || !rootfs)
      throw new Error(
        "Set FIRECRACKER_KERNEL and FIRECRACKER_ROOTFS (see evals/worlds.md)",
      );
    const dir = await mkdtemp(join(tmpdir(), "eval-vm-"));
    try {
      // Only a private root disk and a bounded exchange disk enter the VM.
      // No host directories, network interfaces or credentials are attached.
      const root = join(dir, "root.ext4");
      const exchange = join(dir, "exchange");
      await copyFile(rootfs, root);
      await writeFile(
        exchange,
        Buffer.from(JSON.stringify(scenario)).toString("base64") + "\n",
      );
      await truncate(exchange, 32 * 1024 * 1024);
      const config = {
        "boot-source": {
          kernel_image_path: resolve(kernel),
          boot_args:
            "console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/cadet/evals/init.sh",
        },
        "machine-config": { vcpu_count: 4, mem_size_mib: 8192 },
        drives: [
          {
            drive_id: "root",
            path_on_host: root,
            is_root_device: true,
            is_read_only: false,
          },
          {
            drive_id: "exchange",
            path_on_host: exchange,
            is_root_device: false,
            is_read_only: false,
          },
        ],
      };
      await writeFile(join(dir, "vm.json"), JSON.stringify(config));
      await exec("firecracker", ["--no-api", "--config-file", "vm.json"], {
        cwd: dir,
        timeout: 1_200_000,
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024 * 1024,
      });
      const output = await readFile(exchange);
      const end = output.indexOf(10);
      if (end === -1)
        throw new Error("Firecracker returned an incomplete record");
      collect(output.toString("utf8", 0, end), scenario, evidence);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};
