const { cp, realpath } = require('node:fs/promises')
const { dirname, join } = require('node:path')
const { execFileSync } = require('node:child_process')

// extraResources filters out root node_modules, including npm's bundled
// dependencies. Copy the self-contained CLI after packing, before signing.
module.exports = async ({ appOutDir, packager }) => {
  const source = dirname(await realpath(require.resolve('npm/package.json')))
  const dest = join(packager.getResourcesDir(appOutDir), 'pi-npm')
  await cp(source, dest, { recursive: true })
  const version = execFileSync(process.execPath, [join(dest, 'bin', 'npm-cli.js'), '--version'], {
    encoding: 'utf8', cwd: dest,
  }).trim()
  if (version !== require('./package.json').devDependencies.npm) throw Error('打包的 npm 版本不符')
}
