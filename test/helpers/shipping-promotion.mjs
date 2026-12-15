import fs from 'node:fs'
import path from 'node:path'

// The versioning fixtures deliberately use many different lessons. Check the
// named clause supplied by each fixture and the preserved shipping control.
export function shippingChecks(guidance) {
  const head="const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs')\n"
  return {format:1,extension:'mjs',cases:['shipping control'],
    patchTest:head+"test('shipping control',async()=>assert.equal((await import('./candidate.mjs')).freeShipping(60),true))",
    wordingTest:head+"test('shipping control',()=>assert.equal(fs.readFileSync('lesson.txt','utf8'),"+JSON.stringify(guidance)+"))"}
}

export function reviewFile(repo,guidance) {
  const review=path.join(repo,'promotion-checks.json')
  fs.writeFileSync(review,JSON.stringify(shippingChecks(guidance)))
  return review
}
