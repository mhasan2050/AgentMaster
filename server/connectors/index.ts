import { microsoft365, sharepoint } from "./graph.js";
import { imap } from "./imap.js";
import { jiraConnector } from "./jira.js";
import { files, networkShare } from "./files.js";
import { azureBlob, s3Connector } from "./storage.js";
import { mcp } from "./mcp.js";
import type { Connector } from "./common.js";

export const connectors: Record<string, Connector> = {
  microsoft365, imap, jira: jiraConnector, sharepoint, files, network: networkShare, s3: s3Connector, azureblob: azureBlob, mcp
};

/** What the console offers. CRM and accounting systems are reached through their vendors' MCP servers. */
export const catalog: { id: string; type: string; name: string; description: string; preset?: Record<string, string> }[] = [
  { id: "microsoft365", type: "microsoft365", name: "Microsoft 365 mail", description: "Read, search and draft email in a selected mailbox; send with approval." },
  { id: "imap", type: "imap", name: "IMAP email", description: "Read and search a mailbox on any IMAP server." },
  { id: "jira", type: "jira", name: "Jira", description: "Search and read issues; comment or create with approval." },
  { id: "sharepoint", type: "sharepoint", name: "SharePoint", description: "List, search and read files in a selected site." },
  { id: "files", type: "files", name: "Files and folders", description: "Read a selected folder mounted on the application host." },
  { id: "network", type: "network", name: "Network file shares", description: "Read a selected folder on a mounted SMB or NFS share." },
  { id: "s3", type: "s3", name: "Amazon S3", description: "List and read objects in a bucket or prefix." },
  { id: "azureblob", type: "azureblob", name: "Azure Blob Storage", description: "List and read blobs in a container or prefix." },
  { id: "crm", type: "mcp", name: "CRM", description: "Connect your CRM through its vendor's MCP server.", preset: { category: "crm" } },
  { id: "accounting", type: "mcp", name: "Accounting", description: "Connect accounting software through its MCP server.", preset: { category: "accounting" } },
  { id: "mcp", type: "mcp", name: "MCP servers", description: "Connect any approved MCP-compatible service.", preset: { category: "mcp" } }
];
