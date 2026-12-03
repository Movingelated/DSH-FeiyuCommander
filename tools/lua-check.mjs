// Authoritative Lua syntax check using luaparse (a real parser), not a
// keyword counter. Prints the exact line/column of the first syntax error.
import fs from 'node:fs'
import luaparse from 'luaparse'

const path = process.argv[2]
const ver = process.argv[3] || '5.1'
if (!path) { console.error('usage: node lua-check.mjs <file.scar> [5.1|5.2|5.3]'); process.exit(2) }
const src = fs.readFileSync(path, 'utf8')

try {
  luaparse.parse(src, { luaVersion: ver, locations: true, scope: false })
  console.log(`SYNTAX OK (lua ${ver}) - ${path}`)
} catch (e) {
  console.log(`SYNTAX ERROR (lua ${ver}) - ${path}`)
  console.log(`  message: ${e.message}`)
  if (e.line !== undefined) {
    console.log(`  at line ${e.line}, column ${e.column}`)
    const lines = src.split(/\r?\n/)
    for (let i = Math.max(0, e.line - 3); i < Math.min(lines.length, e.line + 2); i++) {
      console.log(`  ${String(i + 1).padStart(5)} | ${lines[i]}`)
    }
  }
  process.exit(1)
}
