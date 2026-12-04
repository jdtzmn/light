// Stand-in for Pi run directly (`light -p`, `light list`, `light -- ...`): reports what it was given.
if (process.argv[2] === '--version') {
  console.log('9.9.9');
} else {
  const { argv, env } = process;
  console.log(
    JSON.stringify({
      argv: argv.slice(2),
      cwd: process.cwd(),
      control: env.LIGHT_HOST_CONTROL ?? null,
      claims: env.LIGHT_HOST_CLAIMS ?? null,
      sessionDir: env.PI_CODING_AGENT_SESSION_DIR ?? null,
      token: env.OSC7577_TOKEN ?? null,
    }),
  );
  process.exitCode = argv.includes('fail') ? 3 : 0;
}
