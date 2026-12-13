import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp } from "@phosphor-icons/react";

export function todoScrollBehavior(): ScrollBehavior {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
}

export function TodoPageTitle() {
  const title = useRef<HTMLHeadingElement>(null);
  const [buttonHost, setButtonHost] = useState<Element | null>(null);

  useEffect(() => {
    const heading = title.current;
    if (!heading) return;
    const pane = heading.closest(".view-scroll");
    const host = heading.closest(".app-main, .web-main") ?? document.body;
    // The desktop scrolls its content pane; the web page scrolls the viewport.
    const observer = new IntersectionObserver(([entry]) => {
      const above = !entry.isIntersecting && entry.boundingClientRect.bottom < (entry.rootBounds?.top ?? 0);
      setButtonHost(above ? host : null);
    }, {root: pane, rootMargin: "240px 0px 0px"});
    observer.observe(heading);
    return () => observer.disconnect();
  }, []);

  const returnToTop = () => {
    const heading = title.current;
    if (!heading) return;
    heading.focus({preventScroll: true});
    const pane = heading.closest(".view-scroll") ?? window;
    pane.scrollTo({top: 0, behavior: todoScrollBehavior()});
  };

  return <>
    <h1 ref={title} tabIndex={-1}>今天要完成什么</h1>
    {buttonHost && createPortal(
      <button className="todo-back-to-top" type="button" onClick={returnToTop}>
        <ArrowUp size={15} aria-hidden="true" />回到顶部
      </button>, buttonHost
    )}
  </>;
}
