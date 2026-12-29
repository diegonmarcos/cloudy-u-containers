# ══════════════════════════════════════════════════════════════════
# agent-memory.nix — the agentic memory system, ONE declaration, EVERY agent.
#
# THE DEFECT (#556). The store already existed in the shared git tree and no
# agent was pointed at it: a-context-inject-memory.sh had been named
# "inject-memory" since it was written and injected only the principles
# checklist, so every oci-apps agent started with zero recall beside a full
# store it had mounted. The first pass at #556 fixed that — for ONE of the
# three runtimes. `runtime.memory` was declared in my-ai_claude-api's own
# build.json, so measured 2026-09-24 inside the running containers:
#
#   cloud-agi-claude  AGENT_MEMORY_DIR=/home/appuser/git/cloud-me-pvt-my-ai/4___ASSETS___/4.3.Memory/home-diego
#   my-ai-api (goose) AGENT_GIT_TREE only — no AGENT_MEMORY_* at all
#   hermes-agent      AGENT_GIT_TREE only — no AGENT_MEMORY_* at all
#
# Two of the three agents still ran with zero recall, behind a ticket that read
# as done and a hook whose name said otherwise. A per-container declaration of
# a fleet-wide fact is what produced that, and it is the same shape #561
# removed from `agent.git_tree_mount` one file over: three containers, three
# answers, nothing checking.
#
# So the memory system is declared HERE, next to nothing else, and published by
# engine.nix to EVERY container that mounts the tree. A container that mounts
# the tree the store lives in and is not told where the store is cannot happen.
#
# LAYOUT IS LOAD-BEARING AND MEASURED — do not "tidy" it. Claude Code
# auto-loads the index PLUS every .md under SUBDIRECTORIES of the index's
# directory. A reorg that moved the entries to memory/<type>/ turned 129 entry
# files into auto-loaded imports and took session preload from ~4.5k to ~87k
# tokens (350,661 chars). The entries therefore sit OUTSIDE the index's
# directory, are read on demand, and the index's directory must never gain a
# subdirectory. That is why `entries` is a SIBLING name, not a child of the
# index: the two cannot be nested by editing one string.
#
# PURE ON PURPOSE — builtins only, no pkgs, no lib. This is what lets the
# tester EVALUATE it (and mutation-prove it) without a nixpkgs checkout, the
# same reason memory-ceiling.nix is written this way.
# ══════════════════════════════════════════════════════════════════

{ gitTreeMount        # the ONE canonical mount path, from engine.nix
, buildJson           # the service's parsed build.json — checked, not read from
, title               # service name, for the error message
}:

let
  # #2098 THE declaration is _git-repos-master 0_claude-sot/agents-memory/memory.schema.json; this directory holds a
  # BYTE COPY of it (memory.schema.json beside this file; infra-ai_am-api/src/code/test/test-am-copy.mjs and the
  # SoT's test-claude-sot.sh fail on drift). Every path, type and the briefing text below are read from it, never
  # retyped: the by-type text this module once taught and the by-repo text that replaced it were two retypings.
  schema = builtins.fromJSON (builtins.readFile ./memory.schema.json);
  st     = schema.store;
  home   = builtins.head st.homes;

  # Where the store lives INSIDE the shared tree. Relative, and joined to the
  # mount below, so the absolute path cannot drift from the mount: they are one
  # binding apart, which is the property that failed when the path was retyped
  # per container.
  repoPath = "${builtins.head st.repo_dir_names}/${st.root}/${home}";

  # The index sits in memory/ and the entries beside memory/, which is the
  # ~/.claude/projects/<slug>/ shape every device sees through its symlinks.
  # Pointers are written relative to memory/
  # (../memory-entries/<repo>/<child>/<type>_<slug>.md), so they resolve the same
  # way here and on the devices. The index used to be read from
  # ${repoPath}/MEMORY.md, where every such pointer resolved to a directory that
  # does not exist.
  #
  # BY REPO, NOT BY TYPE (#546 landed 2026-09-24, cloud-me-pvt-my-ai
  # 1877a7d; owner decision Q1 on #2098). <home>/memory-entries/ is a VIEW of one
  # relative symlink per repo, so an agent following by-type text would write a
  # real memory-entries/<type>/ directory, which check-memory-layout.sh M6 fails
  # RED. <type> is one of `types`, the FILE-NAME PREFIX and the entry's front
  # matter, never a directory.
  dir     = "${gitTreeMount}/${repoPath}";
  index   = st.index;
  entries = st.entries_view;
  layout  = st.layout;
  pointer = st.pointer;
  # attrNames is sorted, and so is am.mjs briefing(): the two renderings are compared byte for byte.
  types   = builtins.attrNames schema.types;
  apiUrl  = schema.api.mesh_url;

  typesStr = builtins.concatStringsSep " " types;
  typesBar = builtins.concatStringsSep "|" types;

  # The briefing, rendered from the schema. claude has a SessionStart hook and a Read tool, so it ALSO gets the
  # INDEX ITSELF (a-context-inject-memory.sh cats it). goose and hermes have no session hook and no CLAUDE.md;
  # their only declarative context surface is a system-prompt string, so they get this POINTER and read the index
  # with the file/shell tools they do have.
  #
  # #2098 container agents never write memory files: they PROPOSE through am-api (decision Q2: proposed only;
  # decision Q3: one writer, no credential in any agent shell). This text is byte-identical to
  # `node am.mjs briefing <dir>` (test-agent-memory-one-declaration.mjs B1), so there is ONE text.
  #
  # The pointer, never the index content: the index is ~180 lines of pointers
  # and pasting it into every request is the same bulk-load this layout exists
  # to prevent, one layer up.
  briefing = builtins.concatStringsSep "\n" [
    "## MEMORY"
    ""
    "You have persistent memory across sessions (Agents Memory framework, #2098): an INDEX plus entries."
    "  ${dir}/${index}"
    "      the index, one pointer line per entry. READ THIS FIRST, every session."
    "  ${dir}/${entries}/<repo>/<child>/<type>_<slug>.md"
    "      <type> is one of: ${typesStr}; a file-name PREFIX, never a directory."
    "      Pointers are relative to the index's directory: ${pointer}"
    "      Read one ONLY when relevant. Search: GET $AM_API_URL/recall?q=<words> (pointers only)."
    ""
    "NEVER bulk-read the entries: the index exists so that you do not have to."
    "NEVER put anything else in memory/, above all no subdirectory: Claude Code auto-loads every .md under one"
    "(measured: session preload ~4.5k -> ~87k tokens)."
    ""
    "To record something worth keeping you PROPOSE it; never edit the memory files or the index yourself:"
    "  POST $AM_API_URL/entry, Authorization: Bearer $AM_PROPOSE_TOKEN, JSON {\"scope\":\"S1\",\"repo\":\"<repo>\","
    "  \"child\":\"<child or _repo>\",\"type\":\"<${typesBar}>\",\"slug\":\"<kebab>\",\"description\":\"<one-line hook>\","
    "  \"body\":\"<markdown>\",\"author\":\"<runtime>/<role>\",\"session\":\"<tag>\",\"ticket\":\"#N\"}"
    "  It lands as \"proposed\" in the review queue. Same fact again: same slug, never a copy."
    "  NEVER a secret, a token or a verbatim owner quote in an entry (the writer rejects secret patterns)."
    ""
    "An entry may be stale ([stale] in the index): VERIFY it still exists before acting on a named file, flag or container."
    "If the index cannot be read, SAY SO: you are running WITHOUT recall, which is not the same as having nothing to remember."
  ];

  # Same shape, same reason, as engine.nix's git_tree_mount guard: a stale
  # `runtime.memory` left in a build.json would read as the live declaration
  # while the engine used this one. Not hypothetical — that field is where
  # these values came from, and leaving both would let claude's copy drift
  # away from what goose and hermes are told, which is the whole defect.
  guard =
    if ((buildJson.runtime or {}) ? memory)
    then throw ("${title}: runtime.memory is no longer per-container. The "
                + "agentic memory system is declared once in "
                + "_shared/agent-memory.nix and published to EVERY agent "
                + "container as AGENT_MEMORY_DIR / _INDEX / _ENTRIES / "
                + "_TYPES / _BRIEFING. Delete the field.")
    else null;

  # #2414 the briefing names $AM_PROPOSE_TOKEN. Published through a compose `environment`, an unescaped `$` is
  # substituted and the live token lands in the model context; `$$` reaches the container as a literal `$`.
  composeLiteral = builtins.replaceStrings [ "$" ] [ "$$" ];

in
{
  inherit dir index entries pointer types briefing apiUrl;

  # The env block engine.nix splices into every git-tree container. `seq` on the
  # guard, not a bare binding: Nix is lazy, so a throw nothing forces is
  # decoration — a check that passes whether or not the defect is present.
  env = {
    AGENT_MEMORY_DIR      = builtins.seq guard dir;
    AGENT_MEMORY_INDEX    = index;
    AGENT_MEMORY_ENTRIES  = entries;
    AGENT_MEMORY_TYPES    = typesStr;
    AGENT_MEMORY_BRIEFING = composeLiteral briefing;
    # #2098 where container agents propose and recall (mesh, the oci-apps wg0 bind); the bearer
    # AM_PROPOSE_TOKEN comes from each container's own sops fragment, never from here.
    AM_API_URL            = apiUrl;
  };

  # Some runtimes read their system-prompt extension from a name they own and
  # that we cannot change (hermes: HERMES_EPHEMERAL_SYSTEM_PROMPT, which
  # gateway/run_config_loaders.py resolves first and agent/turn_context.py
  # APPENDS to the base prompt at API-call time, so its tool instructions
  # survive). The container declares the env var NAME in build.json; the TEXT
  # stays here. A second copy of the text is how the three runtimes came to be
  # told three different things.
  aliasEnv = agentSpec:
    let a = agentSpec.memory_briefing_env or null;
    in if a == null then {} else { "${a}" = composeLiteral briefing; };
}
