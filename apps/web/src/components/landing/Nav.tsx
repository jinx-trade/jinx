"use client";
import { useEffect, useState } from "react";
import { Logo } from "../ui/Logo";
import { ThemeToggle } from "../ui/ThemeToggle";
import { Button } from "../ui/Button";
import { wrap } from "./Section";

const links = [
  ["How it works", "#method"],
  ["Markets", "#markets"],
  ["Examples", "#examples"],
  ["Safety", "#safety"],
  ["Questions", "#faq"],
];

export function Nav() {
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 8);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);

  return (
    <header className={`fixed inset-x-0 top-0 z-50 bg-paper transition-[border-color] duration-300 ${scrolled || open ? "border-b border-line" : "border-b border-transparent"}`}>
      <div className={`${wrap} flex h-16 items-center gap-10`}>
        <a href="#top" aria-label="Jinx home">
          <Logo />
        </a>
        <nav className="hidden items-center gap-7 md:flex">
          {links.map(([l, h]) => (
            <a key={h} href={h} className="link-draw text-[13.5px] text-ink-2 hover:text-ink">
              {l}
            </a>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          <ThemeToggle />
          <Button href="/new" size="sm" className="hidden sm:inline-flex" arrow>
            Open the app
          </Button>
          <button
            onClick={() => setOpen((o) => !o)}
            aria-label="Menu"
            aria-expanded={open}
            className="relative grid h-9 w-9 place-items-center text-ink md:hidden"
          >
            <span className={`absolute h-px w-4 bg-current transition-transform duration-300 ${open ? "rotate-45" : "-translate-y-[4px]"}`} />
            <span className={`absolute h-px w-4 bg-current transition-transform duration-300 ${open ? "-rotate-45" : "translate-y-[4px]"}`} />
          </button>
        </div>
      </div>
      {open && (
        <nav className={`${wrap} pb-6 md:hidden`}>
          <ul className="border-t border-line">
            {links.map(([l, h]) => (
              <li key={h} className="border-b border-line">
                <a href={h} onClick={() => setOpen(false)} className="flex h-12 items-center text-[16px] text-ink">
                  {l}
                </a>
              </li>
            ))}
          </ul>
          <Button href="/new" className="mt-5 w-full" arrow>
            Open the app
          </Button>
        </nav>
      )}
    </header>
  );
}
