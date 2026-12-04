# ABOUTME: Анимирует рот и веки портрета по проверенным ориентирам и аудио.
# ABOUTME: Цвета, формы и содержимое картинки берутся из готового аватара.
import numpy as np
import cv2


class Region:
    """Локальное поле деформации, плавно стремящееся к нулю за пределами детали."""

    def __init__(self, frame, box, *, freeze_above=False):
        height, width = frame.shape[:2]
        x0, y0, x1, y1 = [coord * size / 1000 for coord, size in zip(box, (width, height, width, height))]
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        rx, ry = (x1 - x0) / 2, (y1 - y0) / 2
        left, top = max(0, int(cx - 2.2 * rx)), max(0, int(cy - 2.7 * ry))
        right, bottom = min(width, int(cx + 2.2 * rx) + 1), min(height, int(cy + 2.7 * ry) + 1)
        self.roi = np.s_[top:bottom, left:right]
        self.original = frame[self.roi].copy()
        self.y, self.x = np.mgrid[:bottom - top, :right - left].astype(np.float32)
        self.dx, self.dy = self.x - (cx - left), self.y - (cy - top)
        self.rx, self.ry = rx, ry
        self.upper_weight = np.clip((self.dy + ry) / ry, 0, 1) if freeze_above else 1

    @staticmethod
    def _map_axis(delta, cross, half, cross_extent, scale):
        extent = half * 2.2
        target = half * scale
        distance = np.abs(delta)
        mapped = np.interp(distance, [0, target, extent], [0, half, extent])
        weight = np.square(np.maximum(0, 1 - (cross / cross_extent) ** 2))
        shift = np.where(distance < extent, weight * (mapped - distance), 0)
        return (np.sign(delta) * shift).astype(np.float32)

    def apply(self, frame, vertical, horizontal=1.0):
        """Изменить форму детали, совместив границы с остальным изображением."""
        dx = self._map_axis(self.dx, self.dy, self.rx, 2.2 * self.ry, horizontal)
        dy = self._map_axis(self.dy, self.dx, self.ry, 2.2 * self.rx, vertical)
        dx *= self.upper_weight
        dy *= self.upper_weight
        changed = (dx != 0) | (dy != 0)
        frame[self.roi][changed] = cv2.remap(self.original, self.x + dx, self.y + dy, cv2.INTER_LINEAR,
                                             borderMode=cv2.BORDER_REPLICATE)[changed]


def mouth_width(audio, rate, fps, frames):
    """Определить округление или растяжение рта по спектру речевого окна."""
    window_size = int(rate * .032)
    padded = np.pad(audio, window_size)
    taper = np.hanning(window_size)
    freqs = np.fft.rfftfreq(window_size, 1 / rate)
    lower = (freqs >= 300) & (freqs < 1200)
    upper = (freqs >= 1200) & (freqs < 3500)
    shape = np.ones(frames, dtype=np.float32)
    for index in range(frames):
        start = int(index * rate / fps) + window_size // 2
        spectrum = np.abs(np.fft.rfft(padded[start:start + window_size] * taper))
        low, high = np.mean(spectrum[lower]), np.mean(spectrum[upper])
        if low + high > 1e-6:
            target = .72 + .55 * high / (low + high)
            shape[index] = .47 * shape[max(0, index - 1)] + .53 * target
    return shape


class Portrait:
    """Подготовленные локальные деформации для рта и видимых глаз."""

    def __init__(self, image, landmarks):
        self.image = image
        self.eyes = [Region(image, box) for box in (landmarks['leftEye'], landmarks['rightEye']) if box is not None]
        self.mouth = Region(image, landmarks['mouth'], freeze_above=not self.eyes)

    def frame(self, openness, width, blink):
        """Получить кадр с отдельным движением рта и век."""
        image = self.image.copy()
        self.mouth.apply(image, .06 + 1.56 * openness, 1 + (width - 1) * openness)
        if blink > .01:
            for eye in self.eyes:
                eye.apply(image, 1 - .97 * blink)
        return image
