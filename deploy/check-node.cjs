// One supported runtime rule for deployment and backup entrypoints.
// node:sqlite is available without an experimental flag on Node 22.13+.
function supportsNode(version) {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  return major >= 24 || (major === 22 && minor >= 13);
}

module.exports = { supportsNode };

if (require.main === module && !supportsNode(process.versions.node)) {
  console.error(`Unsupported Node ${process.version}; require 22.13+ or 24+`);
  process.exitCode = 1;
}
