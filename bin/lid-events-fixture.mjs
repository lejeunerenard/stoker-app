// Trimmed lid fixture: `2025-thanksgiving.jsonl` is gitignored, so the suite
// replays this committed file instead. Regions are the two lid events and the
// slow 15-minute decay, indexed into the capture's timestamped records
const CAPTURE = '2025-thanksgiving.jsonl'
const OUT = 'tests/fixtures/lid-events.jsonl'
const REGIONS = [[236, 275], [365, 405]]

import fs from 'node:fs'

function records (src) {
  const lines = src.split('\n')
  const found = []

  let i = 0
  while (i < lines.length) {
    if (lines[i].indexOf('{"stoker"') !== 0) {
      i += 1
      continue
    }

    let j = i
    let text = lines[j]
    let parsed = null
    while (true) {
      try {
        parsed = JSON.parse(text)
      } catch (err) {
        parsed = null
      }
      if (parsed) break

      j += 1
      if (j >= lines.length) break

      text += lines[j]
    }

    let stamp = null
    let next = j + 1
    if (next < lines.length && lines[next].indexOf('{ "timestamp"') === 0) {
      stamp = JSON.parse(lines[next]).timestamp
      next += 1
    }

    found.push({ poll: parsed, stamp: stamp })
    i = next
  }

  return found
}

const src = fs.readFileSync(CAPTURE, 'utf8')
const all = records(src).filter((entry) => entry.stamp !== null)
const kept = []

for (const [from, to] of REGIONS) {
  for (let i = from; i <= to; i++) kept.push(all[i])
}

const lines = kept.map((entry) => {
  return JSON.stringify({ stoker: entry.poll.stoker, timestamp: entry.stamp })
})

fs.writeFileSync(OUT, lines.join('\n') + '\n')
console.log(`kept ${kept.length} of ${all.length} timestamped records: ${REGIONS.map((range) => range.join('-')).join(', ')}, ${kept[0].stamp} to ${kept[kept.length - 1].stamp}`)
