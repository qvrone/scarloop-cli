// A preload that leaves one open handle, so `scarloop acp serve` must exit on its own once stdin ends.
setInterval(() => {}, 60_000);
