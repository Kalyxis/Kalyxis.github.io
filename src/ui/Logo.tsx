interface LogoProps {
  size?: number
}

const SRC = `${import.meta.env.BASE_URL}logo.png`

/** The Kalyxis mark: the app icon tile, an evening star inside two interlocking rings. */
export function Logo({ size = 24 }: LogoProps) {
  return (
    <img
      className="v-logo"
      src={SRC}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      decoding="async"
      draggable={false}
    />
  )
}
