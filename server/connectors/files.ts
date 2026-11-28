import { promises as fs } from "node:fs";
import path from "node:path";
import { asText, assertTextName, ConnectorError, type Args, type Connector, type Live } from "./common.js";

const READ_BYTES = 65536;

function relative(value: unknown, label: string): string {
  if (value === undefined || value === null || value === "" || value === "/" || value === ".") return "";
  if (typeof value !== "string" || value.length > 500 || value.includes("\0")) throw new ConnectorError(`${label} is invalid`);
  const segments = value.split(/[\\/]+/).filter(part => part && part !== ".");
  if (segments.some(part => part === "..")) throw new ConnectorError(`${label} must stay inside the permitted folder`);
  return segments.join(path.sep);
}
const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + path.sep);

function fileConnector(type: string, rootVariable: string, defaultRoot: string, notes: string[]): Connector {
  const root = () => path.resolve(process.env[rootVariable] || defaultRoot);
  /** Resolves symlinks before every check so a link cannot lead outside the administrator-approved folder. */
  async function base(config: Live["config"]): Promise<string> {
    let mounted: string, folder: string;
    try { mounted = await fs.realpath(root()); }
    catch { throw new ConnectorError(`No folder is mounted at ${root()} in this deployment. Ask the deployment operator to mount one.`); }
    try { folder = await fs.realpath(path.join(mounted, String(config.path ?? ""))); }
    catch { throw new ConnectorError("The configured folder does not exist under the mounted location"); }
    if (!inside(mounted, folder) || !(await fs.stat(folder)).isDirectory()) throw new ConnectorError("The configured folder is not a folder inside the mounted location");
    return folder;
  }
  async function resolve(config: Live["config"], target: string): Promise<{ folder: string; full: string }> {
    const folder = await base(config);
    let full: string;
    try { full = await fs.realpath(path.join(folder, target)); }
    catch { throw new ConnectorError("That file or folder was not found"); }
    if (!inside(folder, full)) throw new ConnectorError("That path is outside the permitted folder");
    return { folder, full };
  }
  const display = (folder: string, full: string) => path.relative(folder, full).split(path.sep).join("/") || "/";

  return {
    type,
    fields: [{ key: "path", label: "Folder (relative to the mounted location)", placeholder: "finance/reports",
      help: "Leave blank to grant the whole mounted location. Agents can read this folder and everything beneath it." }],
    notes,
    async validate(values) {
      const config = { path: relative(values.path, "Folder") };
      await base(config);
      return { config, secrets: {} };
    },
    tools(config) {
      return [{
        name: "list_files", approval: false,
        description: "List files and sub-folders in the permitted folder. Omit folder for the top level.",
        parameters: { type: "object", additionalProperties: false, properties: { folder: { type: "string", description: "Sub-folder path such as reports/2025" } } },
        prepare: (args: Args) => ({ folder: relative(args.folder, "folder") }),
        run: async (_live, args) => {
          const { folder, full } = await resolve(config, String(args.folder));
          if (!(await fs.stat(full)).isDirectory()) throw new ConnectorError("That path is not a folder");
          const names = (await fs.readdir(full)).sort().slice(0, 100);
          const entries = [];
          for (const name of names) {
            try {
              const real = await fs.realpath(path.join(full, name));
              if (!inside(folder, real)) continue;
              const stat = await fs.stat(real);
              entries.push({ path: display(folder, path.join(full, name)), type: stat.isDirectory() ? "folder" : "file", size: stat.isFile() ? stat.size : 0, modified: stat.mtime.toISOString() });
            } catch { /* unreadable or dangling entries are omitted */ }
          }
          return JSON.stringify(entries);
        }
      }, {
        name: "search_files", approval: false,
        description: "Find files whose name contains the given text, anywhere beneath the permitted folder.",
        parameters: { type: "object", required: ["query"], additionalProperties: false, properties: { query: { type: "string" } } },
        prepare: (args: Args) => {
          if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 100) throw new ConnectorError("query must be 1 to 100 characters");
          return { query: args.query.trim().toLowerCase() };
        },
        run: async (_live, args) => {
          const folder = await base(config);
          const matches: string[] = [];
          const queue: { directory: string; depth: number }[] = [{ directory: folder, depth: 0 }];
          let visited = 0;
          while (queue.length && visited < 5000 && matches.length < 30) {
            const { directory, depth } = queue.shift()!;
            let entries: import("node:fs").Dirent[];
            try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { continue; }
            for (const entry of entries) {
              if (++visited > 5000 || matches.length >= 30) break;
              // Symbolic links are not followed while searching.
              if (entry.isDirectory() && depth < 8) queue.push({ directory: path.join(directory, entry.name), depth: depth + 1 });
              else if (entry.isFile() && entry.name.toLowerCase().includes(String(args.query))) matches.push(display(folder, path.join(directory, entry.name)));
            }
          }
          return JSON.stringify({ matches, complete: !queue.length && visited <= 5000 });
        }
      }, {
        name: "read_file", approval: false,
        description: "Read a plain-text file from the permitted folder using a path returned by list_files or search_files.",
        parameters: { type: "object", required: ["path"], additionalProperties: false, properties: { path: { type: "string" } } },
        prepare: (args: Args) => {
          const target = relative(args.path, "path");
          if (!target) throw new ConnectorError("path is required");
          assertTextName(target);
          return { path: target };
        },
        run: async (_live, args) => {
          const { full } = await resolve(config, String(args.path));
          assertTextName(full);
          const handle = await fs.open(full, "r").catch(() => { throw new ConnectorError("That file could not be opened"); });
          try {
            const stat = await handle.stat();
            if (!stat.isFile()) throw new ConnectorError("That path is not a file");
            const buffer = Buffer.alloc(Math.min(READ_BYTES, stat.size));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            return asText(buffer.subarray(0, bytesRead), stat.size > bytesRead);
          } finally { await handle.close(); }
        }
      }];
    },
    async test(live) {
      const folder = await base(live.config);
      return `The folder is readable and contains ${(await fs.readdir(folder)).length} item(s).`;
    }
  };
}

export const files = fileConnector("files", "FILE_ACCESS_ROOT", "/data/files", [
  "Agents get read-only access to the selected folder inside the location the deployment operator mounted into the application (FILE_ACCESS_ROOT, /data/files by default). They cannot reach anything else on the host.",
  "Only plain-text files can be read; Office and PDF documents are not supported yet."
]);
export const networkShare = fileConnector("network", "NETWORK_SHARE_ROOT", "/data/shares", [
  "The deployment operator mounts each SMB/CIFS or NFS share on the host with a read-only service account and exposes it under NETWORK_SHARE_ROOT (/data/shares by default). Here you choose which mounted folder an agent may read.",
  "The portal does not store share credentials; access is limited by the mount's own account and by the folder selected here. Only plain-text files can be read."
]);
