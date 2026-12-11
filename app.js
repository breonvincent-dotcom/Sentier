"use strict";

const $ = id => document.getElementById(id);
const local = {lat: 49.443, lon: 0.9638};
const modes = ["Trail", "Course", "Randonnée", "Vélo"];
const formatter = new Intl.NumberFormat("fr-FR", {maximumFractionDigits: 1});
const km = number => formatter.format(number);
const coords = point => [point.lat, point.lon];
const round = value => Number(value.toFixed(5));
const activities = [
  /\btrail\b|sentiers?|forêt/i,
  /course|running|footing|\broute\b/i,
  /rando|marche/i,
  /vélo|velo|vtt|gravel|cyclisme/i
];

let route;
let line;
let map;
let marker;
let busy = false;
let saved = [];
try {
  const stored = JSON.parse(localStorage.getItem("sentier-libre-routes") || "[]");
  if (Array.isArray(stored)) saved = stored;
} catch {}
$("count").textContent = saved.length;

if (window.L) {
  map = L.map("map", {zoomControl: false}).setView(coords(local), 13);
  L.control.zoom({position: "topright"}).addTo(map);
  const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(map);
  const ign = L.tileLayer("https://data.geopf.fr/wmts?SERVICE=WMTS&VERSION=1.0.0&REQUEST=GetTile&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.ign.fr/">IGN</a>'
  });
  L.control.layers({"OpenStreetMap": osm, "Plan IGN": ign}, {}, {position: "topright"}).addTo(map);
  marker = L.circleMarker(coords(local), {radius: 8, fillOpacity: 1, fillColor: "#38794e", color: "white", weight: 3}).addTo(map);
  map.on("click", event => {
    if (busy) return;
    const start = {lat: round(event.latlng.lat), lon: round(event.latlng.lng)};
    $("place").value = coords(start).join(", ");
    setStart(start, "Départ sélectionné");
  });
} else {
  $("map").textContent = "La carte n’a pas pu être chargée.";
}

function setStart(point, label) {
  if (marker) marker.setLatLng(coords(point));
  $("map-label").textContent = label;
}

function status(message, error = false) {
  $("status").textContent = message;
  $("status").dataset.error = error;
}

class ServiceError extends Error {
  constructor(status) {
    super("Service indisponible");
    this.status = status;
  }
}

async function json(url) {
  const response = await fetch(url, {signal: AbortSignal.timeout(14000)});
  if (!response.ok) throw new ServiceError(response.status);
  return response.json();
}

function parseBrief(value) {
  const distance = value.match(/(\d+(?:[,.]\d+)?)\s*(?:km\b|kilomètres?\b)/i);
  const place = value.match(/(?:depuis|au départ de|à partir de|autour de)\s+([^.!?;]+?)(?=\s+avec\b|\s+pour\b|$|[.!?;])/i);
  const activity = activities.findIndex(pattern => pattern.test(value));
  return {distance: distance && Number(distance[1].replace(",", ".")), place: place?.[1].trim(), activity: modes[activity]};
}

$("brief").addEventListener("input", () => {
  const parsed = parseBrief($("brief").value);
  if (parsed.distance >= 2 && parsed.distance <= 100) $("distance").value = parsed.distance;
  if (parsed.place) $("place").value = parsed.place;
  if (parsed.activity) $("activity").value = parsed.activity;
});

async function locate(value) {
  const pair = value.match(/^(-?\d+(?:\.\d+)?)\s*[,;]\s*(-?\d+(?:\.\d+)?)$/);
  if (pair) {
    const [, lat, lon] = pair.map(Number);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return {lat, lon, name: "Départ personnalisé"};
  }
  if (value.toLowerCase() === "saint-martin-de-boscherville") return {...local, name: "Saint-Martin-de-Boscherville"};
  const query = new URLSearchParams({nom: value, fields: "nom,centre", boost: "population", limit: 5});
  const candidates = await json("https://geo.api.gouv.fr/communes?" + query);
  const match = candidates.find(item => item.nom.toLowerCase() === value.toLowerCase() && item.centre) ||
    candidates.find(item => item.centre);
  if (!match) throw new Error("Commune introuvable. Essaie un autre nom ou choisis un départ sur la carte.");
  const [lon, lat] = match.centre.coordinates;
  return {lat, lon, name: match.nom};
}

function project(point, distance, degrees) {
  const rad = Math.PI / 180;
  const bearing = degrees * rad;
  const length = distance / 6371;
  const lat = point.lat * rad;
  const endLat = Math.asin(Math.sin(lat) * Math.cos(length) + Math.cos(lat) * Math.sin(length) * Math.cos(bearing));
  const endLon = point.lon * rad + Math.atan2(Math.sin(bearing) * Math.sin(length) * Math.cos(lat),
    Math.cos(length) - Math.sin(lat) * Math.sin(endLat));
  return {lat: round(endLat / rad), lon: round(((endLon / rad + 540) % 360) - 180)};
}

async function candidate(point, target, activity, bearing, scale) {
  const costing = activity === "Vélo" ? "bicycle" : "pedestrian";
  const locations = [point, project(point, target * scale, bearing), project(point, target * scale, bearing + 70), point]
    .map(({lat, lon}, index) => ({lat, lon, radius: index === 0 || index === 3 ? 400 : 800}));
  const preferences = activity === "Course" ? {use_tracks: 0.15, use_lit: 0.65} :
    activity === "Vélo" ? {bicycle_type: "Hybrid"} : {use_tracks: 0.85, use_hills: 0.75};
  const request = {
    locations, costing, units: "kilometers", directions_type: "none", shape_format: "polyline6",
    costing_options: {[costing]: {...preferences, use_ferry: 0, ferry_cost: 43200}}
  };
  const data = await json("https://valhalla1.openstreetmap.de/route?" + new URLSearchParams({json: JSON.stringify(request)}));
  const trip = data.trip;
  if (!trip?.legs?.length) throw new ServiceError(400);
  const ferryFlags = trip.legs.map(leg => leg.summary?.has_ferry);
  if (trip.summary?.has_ferry === true || ferryFlags.some(flag => flag === true) ||
    (trip.summary?.has_ferry !== false && !ferryFlags.every(flag => flag === false))) {
    throw new ServiceError(400);
  }
  const distance = trip.summary?.length;
  const points = trip.legs.flatMap((leg, index) => decodeShape(leg.shape).slice(index ? 1 : 0));
  if (!(distance > 0) || points.length < 3) throw new Error("Parcours indisponible");
  return {distance, points, ferryFree: true};
}

function decodeShape(encoded) {
  let index = 0;
  let lat = 0;
  let lon = 0;
  const points = [];
  function readDelta() {
    let value = 0;
    let shift = 0;
    let part;
    do {
      if (index >= encoded.length || shift > 30) throw new Error("Tracé incomplet");
      part = encoded.charCodeAt(index++) - 63;
      value |= (part & 31) << shift;
      shift += 5;
    } while (part >= 32);
    return value & 1 ? ~(value >> 1) : value >> 1;
  }
  while (index < encoded.length) {
    lat += readDelta();
    lon += readDelta();
    points.push([lon / 1e6, lat / 1e6]);
  }
  return points;
}

function segmentDistance([a, b], [c, d]) {
  const rad = Math.PI / 180;
  const x = (c - a) * rad * Math.cos((b + d) * rad / 2);
  const y = (d - b) * rad;
  return Math.hypot(x, y) * 6371;
}

function cumulative(points) {
  const lengths = [0];
  for (let index = 1; index < points.length; index++) {
    lengths.push(lengths[index - 1] + segmentDistance(points[index - 1], points[index]));
  }
  return lengths;
}

function score(candidateRoute, target) {
  const seen = new Set();
  let repeated = 0;
  candidateRoute.points.forEach((point, index, points) => {
    if (!index) return;
    const edge = [point.join(","), points[index - 1].join(",")].sort().join("/");
    if (seen.has(edge)) repeated += segmentDistance(point, points[index - 1]);
    seen.add(edge);
  });
  return Math.abs(candidateRoute.distance - target) / target + 1.5 * repeated / candidateRoute.distance;
}

function climbing(altitude) {
  return Math.round((altitude.pointValues ?? altitude.values).reduce((sum, value, index, values) => {
    return index ? sum + Math.max(0, value - values[index - 1]) : 0;
  }, 0));
}

function fitsTarget(option, target, targetClimb) {
  return option.alt && Math.abs(option.distance - target) <= 1 &&
    Math.abs(climbing(option.alt) - targetClimb) <= 100;
}

function altitudeAt(alt, index) {
  const position = alt.lengths[index] / alt.total * (alt.values.length - 1);
  const lower = Math.floor(position);
  return alt.values[lower] + (alt.values[Math.min(lower + 1, alt.values.length - 1)] - alt.values[lower]) * (position - lower);
}

function compareProposals(a, b) {
  if (a.matches !== b.matches) return a.matches ? -1 : 1;
  const repeatsDifference = (a.repeats ?? 0) - (b.repeats ?? 0);
  if (a.matches && repeatsDifference) return repeatsDifference;
  return a.error - b.error + (a.matches ? 0 : 0.35 * repeatsDifference);
}

function addHillRepeats(options, target, targetClimb) {
  let best;
  for (const option of options) {
    const {alt, points, distance} = option;
    if (!alt || distance >= target * 1.1 || climbing(alt) >= targetClimb) continue;
    const heights = points.map((_, index) => altitudeAt(alt, index));
    const baseClimb = heights.reduce((gain, height, index) => index ? gain + Math.max(0, height - heights[index - 1]) : 0, 0);
    // Keep at most one candidate vertex per altitude sample interval.
    const indices = [0];
    const interval = alt.total / (alt.values.length - 1);
    for (let index = 1; index < points.length; index++) {
      if (alt.lengths[index] - alt.lengths[indices.at(-1)] >= interval) indices.push(index);
    }
    for (const first of indices) {
      let variation = 0;
      let next = indices.indexOf(first) + 1;
      for (let last = first + 1; last < points.length && next < indices.length; last++) {
        const length = alt.lengths[last] - alt.lengths[first];
        if (length > 2.5) break;
        variation += Math.abs(heights[last] - heights[last - 1]);
        if (last !== indices[next]) continue;
        next++;
        if (Math.abs(heights[last] - heights[first]) < 30) continue;
        for (let repeats = 1; repeats <= 8; repeats++) {
          const resultDistance = distance + 2 * length * repeats;
          if (resultDistance > target * 1.1) break;
          const resultClimb = baseClimb + variation * repeats;
          if (resultDistance < target * 0.9) continue;
          const distanceError = Math.abs(resultDistance - target);
          const climbError = Math.abs(Math.round(resultClimb) - targetClimb);
          const matches = distanceError <= 1 && climbError <= 100;
          const error = distanceError + climbError / 100;
          const proposal = {option, first, last, repeats, heights, resultDistance, matches, error};
          if (!best || compareProposals(proposal, best) < 0) best = proposal;
        }
      }
    }
  }
  if (!best) return null;
  const {option, first, last, repeats, heights, resultDistance} = best;
  const indices = Array.from({length: option.points.length}, (_, index) => index);
  const outward = indices.slice(first + 1, last + 1);
  const back = indices.slice(first, last).reverse();
  const detour = Array.from({length: repeats}, () => [...outward, ...back]).flat();
  const sequence = [...indices.slice(0, first + 1), ...detour, ...indices.slice(first + 1)];
  const points = sequence.map(index => option.points[index]);
  const pointValues = sequence.map(index => heights[index]);
  const lengths = cumulative(points);
  const total = lengths.at(-1);
  let index = 0;
  const values = Array.from({length: 160}, (_, step) => {
    const position = total * step / 159;
    while (index < lengths.length - 2 && lengths[index + 1] < position) index++;
    const ratio = (position - lengths[index]) / (lengths[index + 1] - lengths[index] || 1);
    return pointValues[index] + ratio * (pointValues[index + 1] - pointValues[index]);
  });
  return {points, distance: resultDistance, alt: {values, pointValues, lengths, total}, repeats, ferryFree: option.ferryFree};
}

async function plan(point, target, activity, targetClimb) {
  const options = [];
  let serviceFailure = false;
  async function collect(bearings, scale) {
    const found = [];
    for (const bearing of bearings) {
      try {
        found.push(await candidate(point, target, activity, bearing, scale));
      } catch (error) {
        serviceFailure ||= !(error instanceof ServiceError) || error.status === 429 || error.status >= 500;
      }
    }
    return found;
  }

  async function measure(routes) {
    await Promise.all(routes.map(async option => {
      try {
        option.alt = await elevations(option.points);
      } catch {
        // A routed loop remains usable when elevation is unavailable.
      }
    }));
  }

  options.push(...await collect(targetClimb === null ? [10, 135, 250] : [10, 80, 135, 200, 250], 0.24));
  if (!options.length && !serviceFailure) options.push(...await collect([10, 135, 250], 0.12));
  if (!options.length) {
    throw new Error(serviceFailure
      ? "Le service de calcul ne répond pas pour le moment. Réessaie dans quelques instants."
      : "Aucune boucle sans bac calculée depuis ce point. Essaie un départ sur un chemin voisin.");
  }

  status("Comparaison du dénivelé des boucles…");
  await measure(options);
  let adjusted;
  if (targetClimb > 0 && !options.some(option => fitsTarget(option, target, targetClimb))) {
    status("Recherche d’une boucle avec répétitions de côte…");
    const shorter = await collect([10, 80, 135, 250], 0.15);
    const intermediate = await collect([45, 115, 215], 0.19);
    const extra = [...shorter, ...intermediate];
    await measure(extra);
    options.push(...extra);
    if (!options.some(option => fitsTarget(option, target, targetClimb))) {
      adjusted = addHillRepeats(options.filter(option => option.alt), target, targetClimb);
    }
  }

  function fit(option) {
    const distanceError = Math.abs(option.distance - target);
    const climbError = targetClimb === null ? 0 : option.alt
      ? Math.abs(climbing(option.alt) - targetClimb) / 100
      : 10;
    const matches = distanceError <= 1 && climbError <= 1;
    const repeatedPath = option.repeats ? 0 : score(option, target) - distanceError / target;
    return {matches, repeats: option.repeats, error: distanceError + climbError + repeatedPath};
  }
  if (adjusted) options.push(adjusted);
  options.sort((a, b) => compareProposals(fit(a), fit(b)));
  const seen = new Set();
  return options.filter(option => {
    const key = JSON.stringify(option.points);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 3);
}

async function elevations(points) {
  const lengths = cumulative(points);
  const total = lengths.at(-1);
  const count = Math.max(12, Math.min(95, Math.ceil(total * 15)));
  const samples = [];
  let index = 1;
  for (let step = 0; step < count; step++) {
    const distance = total * step / (count - 1);
    while (lengths[index] < distance && index < lengths.length - 1) index++;
    const ratio = (distance - lengths[index - 1]) / (lengths[index] - lengths[index - 1] || 1);
    samples.push(points[index - 1].map((value, dimension) => round(value + ratio * (points[index][dimension] - value))));
  }
  const query = new URLSearchParams({longitude: samples.map(point => point[0]).join(","), latitude: samples.map(point => point[1]).join(",")});
  const data = await json("https://api.open-meteo.com/v1/elevation?" + query);
  if (data.elevation?.length !== samples.length || !data.elevation.every(Number.isFinite)) throw new Error("Altitude indisponible");
  return {values: data.elevation, lengths, total};
}

async function weather(point) {
  const query = new URLSearchParams({latitude: point.lat, longitude: point.lon, current: "temperature_2m,precipitation,wind_speed_10m"});
  return (await json("https://api.open-meteo.com/v1/forecast?" + query)).current;
}

$("planner").addEventListener("submit", async event => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  $("generate").disabled = true;
  $("result").hidden = true;
  $("choices").hidden = true;
  route = undefined;
  if (line) {
    line.remove();
    line = undefined;
  }
  status("Recherche du départ…");
  try {
    const point = await locate($("place").value.trim());
    setStart(point, point.name);
    if (map) map.setView(coords(point), 13);
    const target = Number($("distance").value);
    const activity = $("activity").value;
    const targetClimb = $("climb").value === "" ? null : $("climb").valueAsNumber;
    status("Calcul des boucles sur le réseau de chemins…");
    const options = await plan(point, target, activity, targetClimb);
    const proposals = options.map(option => ({
      ...option, id: crypto.randomUUID(), name: point.name, point, target, activity, targetClimb
    }));
    const choices = $("choices");
    const select = $("proposal");
    select.replaceChildren(...proposals.map((item, index) => {
      const option = document.createElement("option");
      option.value = index;
      option.textContent = km(item.distance) + " km · " +
        (item.alt ? km(climbing(item.alt)) + " m D+" : "D+ indisponible") +
        (item.repeats ? " · " + item.repeats + " aller-retour" + (item.repeats > 1 ? "s" : "") : "");
      return option;
    }));
    select.onchange = () => {
      route = proposals[select.selectedIndex];
      show(route);
    };
    choices.hidden = proposals.length < 2;
    route = proposals[0];
    show(route);
    const withinTargets = proposals.some(item => Math.abs(item.distance - target) <= 1 &&
      (targetClimb === null || fitsTarget(item, target, targetClimb)));
    status(withinTargets ? "" : "Aucune proposition dans les marges demandées. Voici les parcours les plus proches trouvés.");
    weather(point).then(meteo => {
      proposals.forEach(item => { item.weather = meteo; });
      if (proposals.includes(route)) show(route, false);
    }).catch(() => {});
  } catch (error) {
    status(error.message || "Impossible de générer un parcours.", true);
  } finally {
    busy = false;
    $("generate").disabled = false;
  }
});

function show(item, fit = true) {
  if (fit) {
    $("coros-help").hidden = true;
    if (line) line.remove();
    if (map) {
      line = L.polyline(item.points.map(([lon, lat]) => [lat, lon]), {color: "#216544", weight: 5}).addTo(map);
      setStart(item.point, item.name);
      map.fitBounds(line.getBounds(), {padding: [28, 28], maxZoom: 16});
    }
  }
  $("result").hidden = false;
  $("route-activity").textContent = item.activity + " · Boucle";
  $("route-title").textContent = item.name;
  $("metric-distance").textContent = km(item.distance) + " km";
  const values = item.alt?.values;
  $("metric-climb").textContent = values ? climbing(item.alt) + " m" : "—";
  $("metric-weather").textContent = item.weather ? Math.round(item.weather.temperature_2m) + " °C" : "—";
  const notes = [];
  if (item.repeats) notes.push("Ce parcours comprend " + item.repeats + " aller-retour" + (item.repeats > 1 ? "s" : "") + " sur la même côte.");
  notes.push(item.ferryFree ? "Parcours sans bac." : "Ancien parcours : relance le calcul pour obtenir un tracé vérifié sans bac.");
  $("export").disabled = !item.ferryFree;
  $("coros").disabled = !item.ferryFree;
  if (Number.isFinite(item.target)) {
    const distanceError = Math.abs(item.distance - item.target);
    notes.push("Distance demandée : " + km(item.target) + " km (écart de " + km(distanceError) + " km).");
  }
  if (item.targetClimb != null) {
    const requested = "D+ souhaité : " + km(item.targetClimb) + " m.";
    notes.push(values ? "D+ souhaité : " + km(item.targetClimb) + " m (écart de " +
      km(Math.abs(climbing(item.alt) - item.targetClimb)) + " m)." :
      requested + " Le service d’altitude n’a pas renvoyé d’estimation.");
  }
  if (item.weather) notes.push("Vent " + km(item.weather.wind_speed_10m) + " km/h · Précipitations " + km(item.weather.precipitation) + " mm · Open-Meteo.");
  $("route-note").textContent = notes.join(" ");
  $("save").textContent = saved.some(entry => entry.id === item.id) ? "Enregistré" : "Enregistrer";
  $("save").disabled = saved.some(entry => entry.id === item.id);
  $("profile").hidden = !values;
  if (values) drawProfile(values, item.distance);
}

function drawProfile(values, distance) {
  const canvas = $("profile");
  const ctx = canvas.getContext("2d");
  const {width, height} = canvas;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const x = index => 54 + index / (values.length - 1) * (width - 72);
  const y = value => height - 33 - (value - min) / Math.max(1, max - min) * (height - 51);
  ctx.clearRect(0, 0, width, height);
  ctx.font = "22px system-ui";
  ctx.fillStyle = "#526458";
  ctx.fillText(Math.round(max) + " m", 2, 20);
  if (max !== min) ctx.fillText(Math.round(min) + " m", 2, height - 35);
  ctx.fillText("0 km", 54, height - 4);
  ctx.textAlign = "right";
  ctx.fillText(km(distance) + " km", width - 18, height - 4);
  ctx.textAlign = "left";
  ctx.beginPath();
  values.forEach((value, index) => index ? ctx.lineTo(x(index), y(value)) : ctx.moveTo(x(index), y(value)));
  ctx.strokeStyle = "#216544";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.lineTo(x(values.length - 1), height - 32);
  ctx.lineTo(x(0), height - 32);
  ctx.closePath();
  ctx.fillStyle = "#dceccf";
  ctx.fill();
}

function updateSaved(items) {
  try {
    localStorage.setItem("sentier-libre-routes", JSON.stringify(items));
    saved = items;
    $("count").textContent = saved.length;
    return true;
  } catch {
    status("Le navigateur ne permet pas d’enregistrer ce parcours. Tu peux télécharger le GPX.", true);
    return false;
  }
}

$("save").onclick = () => {
  if (!busy && route && updateSaved([route, ...saved])) show(route, false);
};

function renderSaved() {
  const list = $("saved-list");
  list.replaceChildren();
  if (!saved.length) list.textContent = "Tes parcours enregistrés apparaîtront ici.";
  for (const item of saved) {
    const row = document.createElement("div");
    row.className = "saved-row";
    const label = document.createElement("span");
    label.textContent = item.name + " · " + km(item.distance) + " km";
    const open = document.createElement("button");
    open.textContent = "Ouvrir";
    open.className = "quiet";
    open.onclick = () => {
      if (busy) return;
      route = item;
      $("choices").hidden = true;
      show(item);
      $("saved").close();
    };
    const remove = document.createElement("button");
    remove.textContent = "Retirer";
    remove.className = "quiet";
    remove.onclick = () => {
      if (updateSaved(saved.filter(entry => entry.id !== item.id))) {
        renderSaved();
        if (route?.id === item.id) show(route, false);
      }
    };
    row.append(label, open, remove);
    list.append(row);
  }
}

$("open-saved").onclick = () => {
  renderSaved();
  $("saved").showModal();
};

function gpxFile(route) {
  const name = "Sentier Libre - " + route.name;
  const safe = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const alt = route.alt;
  const points = route.points.map(([lon, lat], index) => {
    const position = alt?.total ? alt.lengths[index] / alt.total * (alt.values.length - 1) : null;
    const value = alt?.pointValues?.[index] ?? (position === null ? null : alt.values[Math.round(position)]);
    const elevation = value === null ? "" : "<ele>" + value.toFixed(1) + "</ele>";
    return '<trkpt lat="' + lat + '" lon="' + lon + '">' + elevation + "</trkpt>";
  });
  const gpx = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="Sentier Libre" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>' +
    safe + "</name><trkseg>" + points.join("\n") + "</trkseg></trk></gpx>";
  const filename = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-") + ".gpx";
  return new File([gpx], filename, {type: "application/gpx+xml"});
}

function downloadGpx(file) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$("export").onclick = () => {
  if (route?.ferryFree) downloadGpx(gpxFile(route));
};

$("coros").onclick = async () => {
  if (!route?.ferryFree) return;
  const file = gpxFile(route);
  const share = {files: [file]};
  const help = $("coros-help");
  if (navigator.canShare?.(share)) {
    try {
      help.textContent = "Dans le menu de partage, choisis COROS, puis Enregistrer. Si COROS n’apparaît pas, télécharge le GPX et partage-le depuis l’app Fichiers.";
      help.hidden = false;
      await navigator.share(share);
      return;
    } catch (error) {
      if (error.name === "AbortError") return;
    }
  }
  downloadGpx(file);
  help.textContent = "Sur ton iPhone, ouvre le GPX dans Fichiers, puis touche Partager → COROS → Enregistrer. Tu peux ensuite synchroniser le parcours avec ta montre.";
  help.hidden = false;
};
