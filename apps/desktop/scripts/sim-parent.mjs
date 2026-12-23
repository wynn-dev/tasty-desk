// Bun preload for the test server only. Its stdin pipe closes even if the worker gets SIGKILL.
process.stdin.on('end', () => process.exit(0)).resume()
