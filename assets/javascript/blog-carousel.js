document.querySelectorAll('[data-blog-carousel]:not([data-carousel-ready])').forEach((carousel) => {
  const track = carousel.querySelector('.blog-carousel__track');
  const controls = carousel.querySelector('.blog-carousel__controls');
  const previous = carousel.querySelector('[data-carousel-prev]');
  const next = carousel.querySelector('[data-carousel-next]');
  const status = carousel.querySelector('[data-carousel-status]');
  if (!track || !controls || !previous || !next || !status || track.children.length < 2) {
    return;
  }

  const count = track.children.length;
  const current = () => Math.min(count - 1, Math.max(0,
    Math.round(track.scrollLeft / (track.clientWidth || 1))));
  const update = () => {
    const index = current();
    const message = `Card ${index + 1} of ${count}`;
    if (status.textContent !== message) {
      status.textContent = message;
      previous.setAttribute('aria-disabled', index === 0);
      next.setAttribute('aria-disabled', index === count - 1);
    }
  };
  const go = (step) => {
    const index = current() + step;
    if (index >= 0 && index < count) {
      track.scrollLeft = index * track.clientWidth;
      update();
    }
  };

  previous.addEventListener('click', () => go(-1));
  next.addEventListener('click', () => go(1));
  track.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      go(event.key === 'ArrowLeft' ? -1 : 1);
    }
  });
  track.addEventListener('scroll', update, { passive: true });

  update();
  controls.hidden = false;
  carousel.dataset.carouselReady = '';
});
