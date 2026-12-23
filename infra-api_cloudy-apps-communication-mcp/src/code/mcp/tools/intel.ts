// #2214 M7 the Mail Intelligence methods of the `mail` tool (search and knowledge graph), schemas and handlers.
// The HTTP client is dependency-free (../intel/client.ts) so its test runs without node_modules.
import { z } from "zod";
import { intelResult } from "../intel/client.js";

export const mailSemanticSearchSchema = {
  q: z.string().min(1).describe("What to look for, in plain words"),
  mode: z.enum(["semantic", "hybrid", "keyword"]).default("hybrid").describe("semantic = by meaning; hybrid = meaning + words (default); keyword = words only"),
  folder: z.string().optional().describe("Declared folder code, e.g. 1A1"),
  from: z.string().optional().describe("Sender address or domain"),
  after: z.string().optional().describe("ISO date: only mail received after it"),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
export const mailGraphNeighborsSchema = {
  node: z.string().min(1).describe("An address, a domain, a person's name, a thread id, or kind:key (address:, person:, domain:, thread:, message:, folder:)"),
  edge: z.enum(["sent", "to", "cc", "replied_to", "in_thread", "filed_as", "at", "uses", "introduced"]).optional().describe("Follow only this edge kind"),
  depth: z.coerce.number().int().min(1).max(3).default(1).describe("Hops, 1 to 3"),
  limit: z.coerce.number().int().min(1).max(500).default(50),
};
export const mailGraphPathSchema = {
  a: z.string().min(1).describe("Start node (same forms as node)"),
  b: z.string().min(1).describe("End node"),
  max_depth: z.coerce.number().int().min(1).max(6).default(6).describe("Hops at most (a mail between two people is 2 hops)"),
};
export const mailGraphThreadsSchema = {
  node: z.string().min(1).describe("A person, an address or a domain"),
  state: z.enum(["awaiting_me", "awaiting_them"]).optional().describe("awaiting_me = the last message is not mine; awaiting_them = it is"),
  limit: z.coerce.number().int().min(1).max(200).default(20),
};
export const mailThreadSchema = {
  id: z.string().min(1).describe("Thread id (from mail_graph_threads or a graph node thread:<id>)"),
};

export const handle_mail_semantic_search = (p: Record<string, unknown>) => intelResult("mail_semantic_search", p);
export const handle_mail_graph_neighbors = (p: Record<string, unknown>) => intelResult("mail_graph_neighbors", p);
export const handle_mail_graph_path = (p: Record<string, unknown>) => intelResult("mail_graph_path", p);
export const handle_mail_graph_threads = (p: Record<string, unknown>) => intelResult("mail_graph_threads", p);
export const handle_mail_thread = (p: Record<string, unknown>) => intelResult("mail_thread", p);
