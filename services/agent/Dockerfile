# myna-agent for Dokploy (or any Docker host). Build context: services/agent.
FROM rust:1-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 1000 agent \
    && mkdir /data && chown agent:agent /data
USER agent
# Claude Code CLI for the `claude-code` provider (official installer), signed in through
# CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`.
RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/home/agent/.local/bin:${PATH}"
COPY --from=build /src/target/release/myna-agent /usr/local/bin/myna-agent
WORKDIR /data
VOLUME /data
CMD ["myna-agent", "run", "--config", "/data/agent.toml"]
