import type { Matrix4 } from 'three'
import type { SeedthreeChunk } from './streamer'
import { assignBlocksToSpecies, assignSlotsToSpecies, groupChunkSlotsBySpecies } from './engine'

/** Keep the legacy seed domains and chunk bounds when splitting a mixed planting. */
export function dividePlanting(slots: Matrix4[], chunks: SeedthreeChunk[], weights: number[], seed: number, mode: string) {
  const count = weights.length
  if (count === 1) return [{ slots, chunks }]
  if (mode === 'random') {
    const owners = assignSlotsToSpecies(slots.length, weights, seed, 'chunk-slot-mix')
    const groups = groupChunkSlotsBySpecies(chunks, owners, count)
    return groups.speciesSlotsIdx.map((indices, i) => ({
      slots: indices.map(index => slots[index]), chunks: groups.speciesChunks[i],
    }))
  }
  const groups = weights.map(() => ({ slots: [] as Matrix4[], chunks: [] as SeedthreeChunk[] }))
  if (chunks.length >= count * 4) {
    const owners = assignBlocksToSpecies(chunks, weights, seed)
    chunks.forEach((chunk, i) => {
      const group = groups[owners[i]]
      const start = group.slots.length
      chunk.idx.forEach(index => group.slots.push(slots[index]))
      group.chunks.push({ ...chunk, idx: chunk.idx.map((_, k) => start + k) })
    })
  } else {
    const owners = assignSlotsToSpecies(slots.length, weights, seed)
    slots.forEach((slot, i) => groups[owners[i]].slots.push(slot))
    for (const group of groups) {
      if (group.slots.length) group.chunks.push({ ...chunks[0], idx: group.slots.map((_, i) => i) })
    }
  }
  return groups
}
