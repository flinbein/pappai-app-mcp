# The controller's test image with both packages installed as a user would: from their archives.
FROM pappai-test-agents
WORKDIR /opt/pkgs
COPY kit.tgz tui.tgz mcp.tgz ./
# The sources have no released version; without the overrides npm would add published ones for the APP.
RUN npm init -y >/dev/null && npm pkg set 'overrides[@flinbein/pappai-agent-kit]=file:kit.tgz' 'overrides[@flinbein/pappai-tui]=file:tui.tgz' && npm i --ignore-scripts --no-audit --no-fund ./kit.tgz ./tui.tgz ./mcp.tgz @modelcontextprotocol/node@2.1.3 zod@4 @xterm/headless@6.0.0
COPY servers ./servers
COPY linux/driver.mjs linux/terminal.py ./servers/
COPY linux/app.test.mjs /opt/pappai/tests/mcp-app.test.ts
WORKDIR /opt/pappai
