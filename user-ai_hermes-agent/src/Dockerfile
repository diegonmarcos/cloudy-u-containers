# hermes-agent, slimmed (#2483): upstream plus the fleet toolbelt, the files nothing runs removed, then flattened
# into one layer (a delete in a later layer frees nothing). The ship engine completes the last line with
# `FROM scratch` + `COPY --from=slim / /` + the upstream image's own config, read from the registry.
FROM ghcr.io/diegonmarcos/hermes-agent:upstream AS slim
RUN apt-get update && apt-get install -y --no-install-recommends @AGENT_TOOLBELT_APT@ && rm -rf /var/lib/apt/lists/*
RUN @AGENT_TOOLBELT_EXTRA_RUN@
COPY hermes-slim.py /tmp/hermes-slim.py
RUN /opt/hermes/.venv/bin/python /tmp/hermes-slim.py && rm /tmp/hermes-slim.py
# @FLATTEN-FINAL-STAGE@
