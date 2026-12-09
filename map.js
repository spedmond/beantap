import { AttributionControl, Map as MapLibreMap, Marker } from './vendor/maplibre-gl.mjs';
export const PLACES_MIN_ZOOM = 15;
const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BOSTON_COMMON = [
    -71.0656,
    42.355
];
const MIN_ZOOM = 10;
const MAX_ZOOM = 19;
const FAR_ZOOM = 13.5;
const ACCENT = '#086887';
const element = document.createElement('div');
element.className = 'map-canvas';
let map = null;
let markers = [];
let placeFeatures = [];
let selectedPlace = 0;
let onPlace = ()=>{};
let onView = ()=>{};
let onCamera = ()=>{};
let userFeatures = [];
let userAccuracy = 0;
let userLat = 0;
let userHeading = null;
let searchArea = null;
let searchMarker = null;
let onPick = null;
let pickedMarker = null;
let routeLine = [];
let bottomInset = 0;
const insets = ()=>({
        top: 0,
        right: 0,
        bottom: bottomInset,
        left: 0
    });
const currentView = ()=>{
    const bounds = map.getBounds();
    return {
        west: bounds.getWest(),
        south: bounds.getSouth(),
        east: bounds.getEast(),
        north: bounds.getNorth(),
        zoom: map.getZoom()
    };
};
const isSelected = ()=>[
        '==',
        [
            'get',
            'id'
        ],
        selectedPlace
    ];
function arrowImage() {
    const ratio = Math.min(Math.ceil(window.devicePixelRatio || 1), 3);
    const size = 40;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size * ratio;
    const context = canvas.getContext('2d');
    context.scale(ratio, ratio);
    context.beginPath();
    context.moveTo(20, 5);
    context.lineTo(32, 35);
    context.lineTo(20, 26);
    context.lineTo(8, 35);
    context.closePath();
    context.lineJoin = 'round';
    context.lineWidth = 3;
    context.strokeStyle = '#ffffff';
    context.shadowColor = 'rgba(16, 37, 48, 0.35)';
    context.shadowBlur = 4;
    context.shadowOffsetY = 1;
    context.stroke();
    context.shadowColor = 'transparent';
    context.fillStyle = ACCENT;
    context.fill();
    return {
        image: context.getImageData(0, 0, canvas.width, canvas.height),
        ratio
    };
}
const metersToPixels = (meters, lat)=>{
    const atZoom0 = meters / (40_075_016.686 * Math.cos(lat * Math.PI / 180) / 512);
    return [
        'interpolate',
        [
            'exponential',
            2
        ],
        [
            'zoom'
        ],
        0,
        atZoom0,
        22,
        atZoom0 * 2 ** 22
    ];
};
export function camera() {
    const zoom = map?.getZoom() ?? 12.5;
    return {
        bearing: map?.getBearing() ?? 0,
        atMinZoom: zoom <= MIN_ZOOM + 0.01,
        atMaxZoom: zoom >= MAX_ZOOM - 0.01
    };
}
export function mountMap(slot) {
    slot.replaceWith(element);
    if (map) {
        map.resize();
        return;
    }
    map = new MapLibreMap({
        container: element,
        style: STYLE,
        center: BOSTON_COMMON,
        zoom: 12.5,
        minZoom: MIN_ZOOM,
        maxZoom: MAX_ZOOM,
        attributionControl: false
    });
    map.setPadding(insets());
    element.classList.add('far');
    map.on('movestart', (event)=>{
        if (event.originalEvent) movedByHand = true;
    });
    map.addControl(new AttributionControl({
        compact: true
    }), 'bottom-left');
    map.on('load', ()=>{
        if (map.getLayer('water')) map.setPaintProperty('water', 'fill-color', '#c9e2ec');
        if (map.getLayer('park')) map.setPaintProperty('park', 'fill-color', '#dcebd6');
        map.addSource('search-area', {
            type: 'geojson',
            data: searchAreaData()
        });
        map.addLayer({
            id: 'search-area-fill',
            type: 'fill',
            source: 'search-area',
            paint: {
                'fill-color': ACCENT,
                'fill-opacity': 0.08
            }
        });
        map.addLayer({
            id: 'search-area-line',
            type: 'line',
            source: 'search-area',
            paint: {
                'line-color': ACCENT,
                'line-width': 1.5,
                'line-opacity': 0.6,
                'line-dasharray': [
                    3,
                    2
                ]
            }
        });
        map.addSource('places', {
            type: 'geojson',
            data: {
                type: 'FeatureCollection',
                features: placeFeatures
            }
        });
        map.addLayer({
            id: 'places',
            type: 'circle',
            source: 'places',
            minzoom: PLACES_MIN_ZOOM,
            filter: [
                '!',
                isSelected()
            ],
            paint: {
                'circle-color': '#8a8f98',
                'circle-radius': 4.5,
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 1.5
            }
        });
        map.addSource('route', {
            type: 'geojson',
            data: routeData()
        });
        map.addLayer({
            id: 'route-casing',
            type: 'line',
            source: 'route',
            layout: {
                'line-cap': 'round',
                'line-join': 'round'
            },
            paint: {
                'line-color': '#ffffff',
                'line-width': 9
            }
        });
        map.addLayer({
            id: 'route-line',
            type: 'line',
            source: 'route',
            layout: {
                'line-cap': 'round',
                'line-join': 'round'
            },
            paint: {
                'line-color': ACCENT,
                'line-width': 5
            }
        });
        map.addLayer({
            id: 'place-selected',
            type: 'circle',
            source: 'places',
            minzoom: PLACES_MIN_ZOOM,
            filter: isSelected(),
            paint: {
                'circle-color': ACCENT,
                'circle-radius': 7,
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 2
            }
        });
        map.addSource('me', {
            type: 'geojson',
            data: {
                type: 'FeatureCollection',
                features: userFeatures
            }
        });
        map.addLayer({
            id: 'me-accuracy',
            type: 'circle',
            source: 'me',
            paint: {
                'circle-radius': metersToPixels(userAccuracy, userLat),
                'circle-color': ACCENT,
                'circle-opacity': 0.12,
                'circle-stroke-color': ACCENT,
                'circle-stroke-opacity': 0.3,
                'circle-stroke-width': 1,
                'circle-pitch-alignment': 'map'
            }
        });
        map.addLayer({
            id: 'me-dot',
            type: 'circle',
            source: 'me',
            layout: {
                visibility: userHeading === null ? 'visible' : 'none'
            },
            paint: {
                'circle-radius': 7,
                'circle-color': ACCENT,
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 3
            }
        });
        const arrow = arrowImage();
        map.addImage('me-arrow', arrow.image, {
            pixelRatio: arrow.ratio
        });
        map.addLayer({
            id: 'me-arrow',
            type: 'symbol',
            source: 'me',
            layout: {
                'icon-image': 'me-arrow',
                'icon-rotate': userHeading ?? 0,
                'icon-rotation-alignment': 'map',
                'icon-pitch-alignment': 'map',
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                visibility: userHeading === null ? 'none' : 'visible'
            }
        });
        onView(currentView());
    });
    map.on('moveend', ()=>onView(currentView()));
    map.on('rotate', ()=>onCamera(camera()));
    map.on('zoom', ()=>{
        element.classList.toggle('far', map.getZoom() < FAR_ZOOM);
    });
    map.on('zoomend', ()=>onCamera(camera()));
    map.on('mouseenter', 'places', ()=>{
        map.getCanvas().style.cursor = 'pointer';
    });
    map.on('mouseleave', 'places', ()=>{
        map.getCanvas().style.cursor = '';
    });
    map.on('click', (event)=>{
        if (!map.getLayer('places')) return;
        const { x, y } = event.point;
        const hits = map.queryRenderedFeatures([
            [
                x - 10,
                y - 10
            ],
            [
                x + 10,
                y + 10
            ]
        ], {
            layers: [
                'places',
                'place-selected'
            ]
        });
        const distance = (feature)=>{
            const point = map.project(feature.geometry.coordinates);
            return Math.hypot(point.x - x, point.y - y);
        };
        const nearest = hits.sort((a, b)=>distance(a) - distance(b))[0];
        if (nearest) onPlace(Number(nearest.properties.id));
        else onPick?.({
            lat: event.lngLat.lat,
            lng: event.lngLat.lng
        });
    });
}
export function onCameraChange(handler) {
    onCamera = handler;
}
export function showUserLocation(position) {
    userFeatures = position ? [
        {
            type: 'Feature',
            geometry: {
                type: 'Point',
                coordinates: [
                    position.lng,
                    position.lat
                ]
            },
            properties: {}
        }
    ] : [];
    userAccuracy = position?.accuracy ?? 0;
    userLat = position?.lat ?? 0;
    const source = map?.getSource('me');
    if (!source) return;
    source.setData({
        type: 'FeatureCollection',
        features: userFeatures
    });
    map.setPaintProperty('me-accuracy', 'circle-radius', metersToPixels(userAccuracy, userLat));
}
export function showUserHeading(heading) {
    userHeading = heading;
    if (!map?.getLayer('me-arrow')) return;
    map.setLayoutProperty('me-dot', 'visibility', heading === null ? 'visible' : 'none');
    map.setLayoutProperty('me-arrow', 'visibility', heading === null ? 'none' : 'visible');
    if (heading !== null) map.setLayoutProperty('me-arrow', 'icon-rotate', heading);
}
function circleRing(lat, lng, meters, sides = 64) {
    const perLng = 111_320 * Math.cos(lat * Math.PI / 180);
    return Array.from({
        length: sides + 1
    }, (_, i)=>{
        const angle = i / sides * 2 * Math.PI;
        return [
            lng + meters * Math.sin(angle) / perLng,
            lat + meters * Math.cos(angle) / 110_574
        ];
    });
}
const searchAreaData = ()=>({
        type: 'FeatureCollection',
        features: searchArea ? [
            {
                type: 'Feature',
                geometry: {
                    type: 'Polygon',
                    coordinates: [
                        circleRing(searchArea.lat, searchArea.lng, searchArea.radius)
                    ]
                },
                properties: {}
            }
        ] : []
    });
export function setPicking(handler) {
    onPick = handler;
}
export function showPickedSpot(point, pin) {
    if (!point) {
        pickedMarker?.remove();
        pickedMarker = null;
        return;
    }
    if (!map) return;
    if (!pickedMarker) {
        const marker = document.createElement('div');
        marker.className = 'search-pin picked-pin';
        marker.innerHTML = pin;
        pickedMarker = new Marker({
            element: marker,
            anchor: 'bottom'
        });
    }
    pickedMarker.setLngLat([
        point.lng,
        point.lat
    ]).addTo(map);
}
export function showSearchArea(area, pin) {
    const same = area && searchArea && area.lat === searchArea.lat && area.lng === searchArea.lng && area.radius === searchArea.radius;
    if (same || !area && !searchArea) return;
    searchArea = area;
    searchMarker?.remove();
    searchMarker = null;
    if (area && map) {
        const element = document.createElement('div');
        element.className = 'search-pin';
        element.innerHTML = pin;
        searchMarker = new Marker({
            element,
            anchor: 'bottom'
        }).setLngLat([
            area.lng,
            area.lat
        ]).addTo(map);
    }
    map?.getSource('search-area')?.setData(searchAreaData());
}
export function fitSearchArea(padding = {
    top: 120,
    bottom: 110,
    left: 48,
    right: 80
}) {
    if (!map || !searchArea) return;
    const ring = circleRing(searchArea.lat, searchArea.lng, searchArea.radius);
    const lngs = ring.map(([lng])=>lng);
    const lats = ring.map(([, lat])=>lat);
    map.setPadding(insets());
    map.fitBounds([
        [
            Math.min(...lngs),
            Math.min(...lats)
        ],
        [
            Math.max(...lngs),
            Math.max(...lats)
        ]
    ], {
        padding,
        maxZoom: 17
    });
}
const routeData = ()=>({
        type: 'FeatureCollection',
        features: routeLine.length ? [
            {
                type: 'Feature',
                geometry: {
                    type: 'LineString',
                    coordinates: routeLine
                },
                properties: {}
            }
        ] : []
    });
export function showRoute(points) {
    routeLine = points ?? [];
    map?.getSource('route')?.setData(routeData());
}
export function fitRoute() {
    if (!map || routeLine.length < 2) return;
    map.setPadding(insets());
    const lngs = routeLine.map(([lng])=>lng);
    const lats = routeLine.map(([, lat])=>lat);
    map.fitBounds([
        [
            Math.min(...lngs),
            Math.min(...lats)
        ],
        [
            Math.max(...lngs),
            Math.max(...lats)
        ]
    ], {
        padding: {
            top: 120,
            bottom: 110,
            left: 48,
            right: 80
        },
        maxZoom: 17
    });
}
let movedByHand = false;
export const mapMovedByHand = ()=>movedByHand;
export function flyToUser(lat, lng) {
    map?.flyTo({
        center: [
            lng,
            lat
        ],
        zoom: Math.max(map.getZoom(), 16),
        bearing: 0,
        pitch: 0,
        padding: insets()
    });
}
export function mapCenter() {
    const center = map?.getCenter() ?? {
        lat: BOSTON_COMMON[1],
        lng: BOSTON_COMMON[0]
    };
    return {
        lat: center.lat,
        lng: center.lng
    };
}
export function resetNorth() {
    map?.easeTo({
        bearing: 0,
        pitch: 0
    });
}
export function setBottomInset(pixels, animate = true) {
    if (pixels === bottomInset) return;
    bottomInset = pixels;
    if (!map) return;
    if (animate) map.easeTo({
        padding: insets(),
        duration: 250
    });
    else map.setPadding(insets());
}
export function onPlaceClick(handler) {
    onPlace = handler;
}
export function onViewChange(handler) {
    onView = handler;
}
export function showPlaces(places, selected) {
    placeFeatures = places.map((place)=>({
            type: 'Feature',
            geometry: {
                type: 'Point',
                coordinates: [
                    place.lng,
                    place.lat
                ]
            },
            properties: {
                id: place.id
            }
        }));
    selectedPlace = selected;
    const source = map?.getSource('places');
    if (!source) return;
    source.setData({
        type: 'FeatureCollection',
        features: placeFeatures
    });
    map.setFilter('places', [
        '!',
        isSelected()
    ]);
    map.setFilter('place-selected', isSelected());
}
export function showPins(pins, selected) {
    for (const marker of markers)marker.remove();
    markers = pins.map((pin)=>{
        const button = document.createElement('button');
        button.className = `pin ${pin.tone}${pin.id === selected ? ' selected' : ''}`;
        button.dataset.station = String(pin.id);
        button.setAttribute('aria-label', pin.label);
        button.innerHTML = pin.icon;
        const wrapper = document.createElement('div');
        wrapper.className = 'map-pin';
        if (pin.id === selected) wrapper.style.zIndex = '2';
        wrapper.append(button);
        return new Marker({
            element: wrapper,
            anchor: 'top-left'
        }).setLngLat([
            pin.lng,
            pin.lat
        ]).addTo(map);
    });
}
export function focusOn(lat, lng) {
    map?.flyTo({
        center: [
            lng,
            lat
        ],
        zoom: Math.max(map.getZoom(), 15),
        padding: insets()
    });
}
export function zoomBy(direction) {
    if (direction > 0) map?.zoomIn();
    else map?.zoomOut();
}
