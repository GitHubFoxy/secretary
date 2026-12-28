import {readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {gzipSync} from 'node:zlib'
import {join} from 'node:path'

const dir = join(process.argv[2], 'assets')
for (const name of readdirSync(dir)) {
  if (!/^index-[\w-]{8}\.(js|css)$/.test(name)) continue
  const path = join(dir,name)
  writeFileSync(path+'.gz',gzipSync(readFileSync(path)))
}
