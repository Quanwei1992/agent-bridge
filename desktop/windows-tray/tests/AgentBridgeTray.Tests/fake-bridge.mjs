const expectedArguments = [
  "start",
  "--ui",
  "--control-stdio",
  "--keep-running-on-tunnel-failure",
];

const actualArguments = process.argv.slice(2);
if (
  actualArguments.length !== expectedArguments.length ||
  actualArguments.some((value, index) => value !== expectedArguments[index])
) {
  process.stderr.write(
    "fake bridge received unexpected arguments: " + actualArguments.join(" ") + "\n",
  );
  process.exit(2);
}

process.stdout.write(
  "AGENT_BRIDGE_READY\t1\t0.0.0-test\thttp://127.0.0.1:1/mcp\thttp://127.0.0.1:1/health\thttp://127.0.0.1:1/ui/#token=test-token\trunning\n",
);

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (String(chunk).includes("shutdown")) process.exit(0);
});
process.stdin.on("end", () => process.exit(0));

setInterval(() => {}, 1_000);
