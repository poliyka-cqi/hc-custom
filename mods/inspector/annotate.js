ObjC.import("AppKit");

function hexColor(hex) {
  const n = parseInt(String(hex || "#FF4D4F").replace("#", ""), 16);
  return $.NSColor.colorWithSRGBRedGreenBlueAlpha(
    ((n >> 16) & 255) / 255,
    ((n >> 8) & 255) / 255,
    (n & 255) / 255,
    1.0
  );
}

function makeBitmap(width, height) {
  const rep = $.NSBitmapImageRep.alloc
    .initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null,
      width,
      height,
      8,
      4,
      true,
      false,
      $.NSCalibratedRGBColorSpace,
      0,
      0
    )
    .bitmapImageRepByRetaggingWithColorSpace($.NSColorSpace.sRGBColorSpace);
  rep.size = $.NSMakeSize(width, height);
  return rep;
}

function savePng(rep, path) {
  const data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  if (!data || !data.writeToFileAtomically(path, true)) {
    throw new Error("failed to write PNG: " + path);
  }
}

function run(argv) {
  const [png, dir, id, boxesJson] = argv;
  const marks = JSON.parse(boxesJson);
  const srcData = $.NSData.dataWithContentsOfFile(png);
  if (!srcData) throw new Error("failed to read PNG: " + png);
  const src = $.NSBitmapImageRep.imageRepWithData(srcData);
  if (!src) throw new Error("failed to decode PNG: " + png);

  const W = Number(src.pixelsWide);
  const H = Number(src.pixelsHigh);
  const rep = makeBitmap(W, H);

  $.NSGraphicsContext.saveGraphicsState;
  try {
    const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
    $.NSGraphicsContext.setCurrentContext(ctx);
    src.drawInRect($.NSMakeRect(0, 0, W, H));

    for (const b of marks) {
      const bw = Math.max(1, b.w);
      const bh = Math.max(1, b.h);
      hexColor(b.c).setStroke;
      const path = $.NSBezierPath.bezierPathWithRect($.NSMakeRect(b.x, H - b.y - bh, bw, bh));
      path.setLineWidth(3);
      path.stroke;
    }

    const white = $.NSColor.colorWithSRGBRedGreenBlueAlpha(1, 1, 1, 1);
    for (const b of marks) {
      const ty = H - b.ty - b.th;
      hexColor(b.c).setFill;
      $.NSBezierPath.fillRect($.NSMakeRect(b.tx, ty, b.tw, b.th));
      const attrs = $({
        NSFont: $.NSFont.boldSystemFontOfSize(b.fs),
        NSColor: white,
      });
      const label = $(String(b.n));
      const size = label.sizeWithAttributes(attrs);
      label.drawAtPointWithAttributes(
        $.NSMakePoint(b.tx + (b.tw - size.width) / 2, ty + (b.th - size.height) / 2),
        attrs
      );
    }
    ctx.flushGraphics;
  } finally {
    $.NSGraphicsContext.restoreGraphicsState;
  }

  savePng(rep, png);

  const m = 120;
  for (const b of marks) {
    const x0 = Math.max(0, Math.min(b.x, b.tx) - m);
    const y0 = Math.max(0, Math.min(b.y, b.ty) - m);
    const x1 = Math.min(W, b.x + b.w + m);
    const y1 = Math.min(H, b.y + b.h + m);
    const cw = Math.max(1, x1 - x0);
    const ch = Math.max(1, y1 - y0);
    const crop = makeBitmap(cw, ch);
    $.NSGraphicsContext.saveGraphicsState;
    try {
      const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(crop);
      $.NSGraphicsContext.setCurrentContext(ctx);
      rep.drawInRectFromRectOperationFractionRespectFlippedHints(
        $.NSMakeRect(0, 0, cw, ch),
        $.NSMakeRect(x0, H - y0 - ch, cw, ch),
        $.NSCompositingOperationCopy,
        1.0,
        false,
        $()
      );
      ctx.flushGraphics;
    } finally {
      $.NSGraphicsContext.restoreGraphicsState;
    }
    savePng(crop, `${dir}/${id}-${b.n}.png`);
  }
}
