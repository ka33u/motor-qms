/* Isometric motor illustration for the login and lookup panels. */
export function Motor() {
  return (
    <svg
      viewBox="0 0 440 286"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <defs>
        <pattern id="grid" width="28" height="28" patternUnits="userSpaceOnUse">
          <path d="M28 0H0V28" opacity=".16" />
        </pattern>
        <linearGradient id="body">
          <stop stopColor="currentColor" stopOpacity=".06" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".25" />
        </linearGradient>
      </defs>
      <path fill="url(#grid)" stroke="none" d="M0 0H440V286H0Z" />
      <g transform="translate(24 19) rotate(-12 208 155)">
        <path d="M100 212v20l75 13 146-11v-16l-56-10zM101 220l72 12 147-11m-147 11v13M224 183l15 37 34-3-16-32m-109 3 9 38" />
        <path fill="url(#body)" d="M135 43H303C384 43 384 206 303 206H135" />
        <path d="M267 43c85 0 85 163 0 163m-10-163c85 0 85 163 0 163M286 43c85 0 85 163 0 163" />
        {Array.from({ length: 17 }, (_, i) => {
          let a = ((i - 8) * Math.PI) / 18,
            y = 125 + 83 * Math.sin(a),
            x = 147 + 66 * Math.cos(a)
          return <path key={i} d={'M' + x + ' ' + y + 'h111l4 3h-113z'} />
        })}
        <path d="M179 41V12l62-6 42 11v36l-64 6-40-12zm0-29 40 11 64-6m-64 6v36m-39-40 39 10 64-6M188 34l21 5v10l-21-5z" />
        <ellipse cx="137" cy="125" rx="66" ry="85" fill="url(#body)" />
        <ellipse cx="128" cy="125" rx="66" ry="84" />
        <ellipse cx="128" cy="125" rx="59" ry="76" />
        <ellipse cx="124" cy="125" rx="44" ry="57" />
        {Array.from({ length: 8 }, (_, i) => (
          <ellipse
            key={i}
            cx={128 + 52 * Math.cos(i * 0.785)}
            cy={125 + 67 * Math.sin(i * 0.785)}
            rx="3.5"
            ry="4.5"
          />
        ))}
        <path d="M115 88c39 0 39 74 0 74h-11c-38 0-38-74 0-74zm-11 0c38 0 38 74 0 74" />
        <path d="M108 109H26c-16 0-16 32 0 32h82c17 0 17-32 0-32ZM26 109c16 0 16 32 0 32m6-27h48v5H36" />
        <path strokeDasharray="9 4" opacity=".6" d="M-13 125h398M128 12v225M101 259h245" />
        <path opacity=".6" d="M95 252v15m250-15v15m-250-8 9-3v6zm250 0-9-3v6z" />
      </g>
    </svg>
  )
}
