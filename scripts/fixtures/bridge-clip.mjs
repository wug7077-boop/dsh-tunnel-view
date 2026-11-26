// Sutherland–Hodgman in homogeneous clip coordinates, including quads crossing the eye plane.
export function clipPolygon(corners) {
  let polygon = corners
  for (const [axis, sign] of [
    ['x', 1],
    ['x', -1],
    ['y', 1],
    ['y', -1],
    ['z', 1],
    ['z', -1],
  ]) {
    const vertices = []
    let previous = polygon.at(-1)
    if (!previous) return []
    let start = previous.w + sign * previous[axis]
    for (const point of polygon) {
      const end = point.w + sign * point[axis]
      if (start >= 0 !== end >= 0) vertices.push(previous.clone().lerp(point, start / (start - end)))
      if (end >= 0) vertices.push(point)
      previous = point
      start = end
    }
    polygon = vertices
  }
  return polygon
}

export function pixelArea(polygon, width, height) {
  let area = 0
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i],
      b = polygon[(i + 1) % polygon.length]
    area += (a.x * b.y - b.x * a.y) / (a.w * b.w)
  }
  return (Math.abs(area) * width * height) / 8
}
