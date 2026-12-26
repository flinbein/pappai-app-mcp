# The controller's test image with both packages installed as a user would: from their archives.
FROM pappai-test-agents
WORKDIR /opt/pkgs
COPY kit.tgz mcp.tgz ./
RUN npm init -y >/dev/null && npm i --ignore-scripts --no-audit --no-fund ./kit.tgz ./mcp.tgz @modelcontextprotocol/node@2.1.3 zod@4
COPY servers ./servers
COPY linux/driver.mjs ./servers/
COPY linux/app.test.mjs /opt/pappai/tests/mcp-app.test.ts
WORKDIR /opt/pappai
