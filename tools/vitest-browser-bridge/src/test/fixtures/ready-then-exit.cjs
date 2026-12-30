const configuration = JSON.parse(process.env.VITEST_BROWSER_BRIDGE_SESSION);
// Reports that the session is ready, then ends on its own with a non-zero exit code, as a crashed process would.
process.send?.({ type: "ready", sessionId: configuration.sessionId }, () => setTimeout(() => process.exit(3), 50));
setInterval(() => {}, 1_000);
