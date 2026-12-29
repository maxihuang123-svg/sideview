// All illustrations, prices and results belong to the local, fictional store.
export const products = [
  { inStock: true, title: "Studio Pro Headphones", price: 249, category: "Over-ear", art: "headset", tags: "studio headphones acoustic" },
  { inStock: true, title: "AirPulse Earbuds", price: 149, category: "In-ear", art: "buds", tags: "wireless headphones earbuds" },
  { inStock: true, title: "Arc Mini Speaker", price: 89, category: "Portable", art: "speaker", tags: "bluetooth travel speaker" },
  { inStock: true, title: "Cobalt Headphones", price: 189, category: "On-ear", art: "cobalt", tags: "wireless headphones" },
  { inStock: false, title: "Luna Headphones", price: 99, category: "On-ear", art: "headset", tags: "headphones" },
];

export const shopArtwork = `
    <linearGradient id="metal" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#89958e"/><stop offset=".25" stop-color="#49514f"/><stop offset=".7" stop-color="#191f1e"/><stop offset="1" stop-color="#586460"/></linearGradient>
    <linearGradient id="white"><stop stop-color="#b9b8b2"/><stop offset=".33" stop-color="#fff"/><stop offset=".67" stop-color="#fafaf8"/><stop offset="1" stop-color="#cbc9c5"/></linearGradient>
    <radialGradient id="shadow"><stop stop-color="#142622" stop-opacity=".24"/><stop offset="1" stop-color="#142622" stop-opacity="0"/></radialGradient>
    <g id="ear">
      <rect x="-7" y="-25" width="21" height="50" rx="10" fill="url(#metal)"/>
      <rect x="4" y="-28" width="18" height="56" rx="9" fill="currentColor"/>
      <rect x="8" y="-25" width="10" height="49" rx="5" stroke="#fff" stroke-opacity=".16" fill="none"/>
      <path d="M-5 -14v23" stroke="#def0ed" opacity=".45" stroke-linecap="round"/>
    </g>
    <g id="headset">
      <path d="M30 79V61a50 50 0 0 1 100 0v18" stroke="url(#metal)" stroke-width="9" fill="none"/>
      <path d="M35 41a48 48 0 0 1 90 0" fill="none" stroke="currentColor" stroke-width="14" stroke-linecap="round"/>
      <path d="M37 33a49 49 0 0 1 86 0" fill="none" stroke="#fff" stroke-opacity=".26" stroke-width="2"/>
      <use href="#ear" transform="translate(30 85) rotate(-17)"/>
      <use href="#ear" transform="translate(130 85) scale(-1 1) rotate(-17)"/>
    </g>
    <g id="bud">
      <rect x="-5" y="-4" width="17" height="63" rx="8" fill="url(#white)"/>
      <ellipse cx="-5" cy="-2" rx="23" ry="20" fill="url(#white)"/>
      <ellipse cx="-20" cy="0" rx="7" ry="12" fill="#353a38"/>
      <rect x="1" y="-10" width="6" height="13" rx="3" fill="#242a29"/>
      <path d="M-4 49h15" stroke="#a5a8a7" stroke-width="2"/>
    </g>
    <g id="buds">
      <use href="#bud" transform="translate(50 47) rotate(-22)"/>
      <use href="#bud" transform="translate(110 47) scale(-1 1) rotate(-22)"/>
    </g>
    <g id="speaker">
      <rect x="30" y="13" width="100" height="100" rx="26" fill="url(#metal)"/>
      <circle cx="80" cy="62" r="37" fill="#202825" stroke="#828c88" stroke-width="2"/>
      <circle cx="80" cy="62" r="26" fill="url(#metal)" stroke="#101413" stroke-width="2"/>
      <circle cx="80" cy="62" r="12" fill="#191f1e"/>
    </g>`;
