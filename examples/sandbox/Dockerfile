# A base image for percheron sandboxes: git, a shell, and the Claude Code CLI.
# Add your project's toolchain on top (a JDK, Terraform, em), because check
# steps run in the same sandbox as the agent.
#
#   docker build -t percheron-sandbox:base examples/sandbox
#
# The image holds no credentials. The agent's model credential and the token
# that can push are passed in by the adapter when a task or a git command runs.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssh-client procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code \
 && git config --system --add safe.directory '*'

# Agents run as an ordinary user. Claude Code refuses some permission modes as root.
RUN useradd --create-home --shell /bin/bash agent \
 && mkdir -p /workspace /percheron \
 && chown agent:agent /workspace /percheron
USER agent
WORKDIR /workspace
