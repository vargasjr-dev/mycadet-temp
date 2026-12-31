import { progress } from "../progress.js";
import { execFile } from "node:child_process";
import {
  access,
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
import { collect, encodeRequest } from "./guest.js";

const exec = promisify(execFile);
export const firecracker: World = {
  name: "firecracker",
  async run(scenario, profile) {
    progress("Running firecracker guest");
    const kernel =
      process.env.FIRECRACKER_KERNEL || join(import.meta.dir, "vmlinux");
    const rootfs =
      process.env.FIRECRACKER_ROOTFS ||
      join(import.meta.dir, "cadet-evals.ext4");
    await access(kernel);
    const dir = await mkdtemp(join(tmpdir(), "eval-vm-"));
    try {
      // Only a private root disk and a bounded exchange disk enter the VM.
      // No host directories, network interfaces or credentials are attached.
      const root = join(dir, "root.ext4");
      const exchange = join(dir, "exchange");
      // Keep the sparse guest disk sparse on hosts without copy-on-write.
      await exec("cp", [
        "--reflink=auto",
        "--sparse=always",
        "--",
        rootfs,
        root,
      ]);
      await writeFile(exchange, encodeRequest(scenario, profile) + "\n");
      await truncate(exchange, 32 * 1024 * 1024);
      const config = {
        "boot-source": {
          kernel_image_path: resolve(kernel),
          boot_args:
            "console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/cadet/evals/src/worlds/init.sh",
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
      return collect(output.toString("utf8", 0, end), scenario, profile);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};
