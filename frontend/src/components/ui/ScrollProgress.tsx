import { motion, useScroll } from 'framer-motion'

/** Thin mint bar fixed to the top of the viewport that fills as the page is scrolled. */
export function ScrollProgress() {
  const { scrollYProgress } = useScroll()
  return <motion.div className="scroll-progress" style={{ scaleX: scrollYProgress }} aria-hidden />
}
