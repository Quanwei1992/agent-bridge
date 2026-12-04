process.stdout.write(
  "AGENT_BRIDGE_READY\t1\t0.0.0-test\thttp://127.0.0.1:1/mcp\thttp://127.0.0.1:1/health\thttp://127.0.0.1:1/ui/#token=test-token\trunning\n",
);

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (String(chunk).includes("shutdown")) process.exit(0);
});
process.stdin.on("end", () => process.exit(0));

setInterval(() => {}, 1_000);
