// stands in for a stdio JSON-RPC program (an ACP adapter or an MCP server): echo one line from stdin
process.stdin.on('data', (d) => process.stdout.write('child got: ' + d));
process.stdout.write('child up\n');
