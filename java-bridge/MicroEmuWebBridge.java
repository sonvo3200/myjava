import java.awt.Graphics;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.awt.image.DataBufferInt;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Enumeration;
import java.util.Vector;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.zip.CRC32;
import java.util.zip.Deflater;
import javax.imageio.ImageIO;
import org.microemu.DisplayAccess;
import org.microemu.DisplayComponent;
import org.microemu.EmulatorContext;
import org.microemu.MIDletAccess;
import org.microemu.MIDletBridge;
import org.microemu.MIDletContext;
import org.microemu.app.Common;
import org.microemu.app.ui.DisplayRepaintListener;
import org.microemu.app.ui.noui.NoUiDisplayComponent;
import org.microemu.app.util.DeviceEntry;
import org.microemu.app.util.FileRecordStoreManager;
import org.microemu.device.Device;
import org.microemu.device.DeviceDisplay;
import org.microemu.device.DeviceFactory;
import org.microemu.device.FontManager;
import org.microemu.device.InputMethod;
import org.microemu.device.InputMethodEvent;
import org.microemu.device.MutableImage;
import org.microemu.device.impl.ButtonName;
import org.microemu.device.impl.Rectangle;
import org.microemu.device.j2se.J2SEButton;
import org.microemu.device.j2se.J2SEDevice;
import org.microemu.device.j2se.J2SEDeviceButtonsHelper;
import org.microemu.device.j2se.J2SEDeviceDisplay;
import org.microemu.device.j2se.J2SEDisplayGraphics;
import org.microemu.device.j2se.J2SEFontManager;
import org.microemu.device.j2se.J2SEInputMethod;
import org.microemu.device.j2se.J2SEMutableImage;
import org.microemu.device.j2se.J2SESoftButton;

public class MicroEmuWebBridge {

    private static final String LARGE_DEVICE_DESCRIPTOR = "org/microemu/device/large/device.xml";
    private static volatile int screenWidth = clampDimension(Integer.getInteger("microemu.screenWidth", 352), 352);
    private static volatile int screenHeight = clampDimension(Integer.getInteger("microemu.screenHeight", 416), 416);

    private static int clampDimension(int val, int fallback) {
        if (val < 120 || val > 1280) {
            return fallback;
        }
        return val;
    }

    private static final class DirectByteArrayOutputStream extends ByteArrayOutputStream {
        DirectByteArrayOutputStream(int initialSize) {
            super(initialSize);
        }

        byte[] getInternalBuffer() {
            return this.buf;
        }

        int getCount() {
            return this.count;
        }

        void writeIntBEAt(int offset, int value) {
            this.buf[offset] = (byte) ((value >>> 24) & 0xFF);
            this.buf[offset + 1] = (byte) ((value >>> 16) & 0xFF);
            this.buf[offset + 2] = (byte) ((value >>> 8) & 0xFF);
            this.buf[offset + 3] = (byte) (value & 0xFF);
        }
    }

    private static final class FastPngEncoder {
        private static final byte[] PNG_SIGNATURE = new byte[] {
            (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A
        };
        private static final byte[] IHDR_TYPE = new byte[] { 'I', 'H', 'D', 'R' };
        private static final byte[] IDAT_TYPE = new byte[] { 'I', 'D', 'A', 'T' };
        private static final byte[] IEND_CHUNK = new byte[] {
            0x00, 0x00, 0x00, 0x00,
            'I', 'E', 'N', 'D',
            (byte) 0xAE, 0x42, 0x60, (byte) 0x82
        };

        private final CRC32 crc = new CRC32();
        private final byte[] deflateChunk = new byte[16384];
        private final byte[] headerPrefix = new byte[33];
        private int cachedWidth = -1;
        private int cachedHeight = -1;
        private byte[] scanlines = null;
        private DirectByteArrayOutputStream outBuf = null;
        private Deflater deflater = null;
        private int deflaterLevel = -1;

        private void ensureHeaderPrefix(int width, int height) {
            if (cachedWidth == width && cachedHeight == height) {
                return;
            }
            cachedWidth = width;
            cachedHeight = height;
            System.arraycopy(PNG_SIGNATURE, 0, headerPrefix, 0, 8);
            // IHDR length = 13
            headerPrefix[8] = 0;
            headerPrefix[9] = 0;
            headerPrefix[10] = 0;
            headerPrefix[11] = 13;
            System.arraycopy(IHDR_TYPE, 0, headerPrefix, 12, 4);
            // Width (4B BE)
            headerPrefix[16] = (byte) ((width >>> 24) & 0xFF);
            headerPrefix[17] = (byte) ((width >>> 16) & 0xFF);
            headerPrefix[18] = (byte) ((width >>> 8) & 0xFF);
            headerPrefix[19] = (byte) (width & 0xFF);
            // Height (4B BE)
            headerPrefix[20] = (byte) ((height >>> 24) & 0xFF);
            headerPrefix[21] = (byte) ((height >>> 16) & 0xFF);
            headerPrefix[22] = (byte) ((height >>> 8) & 0xFF);
            headerPrefix[23] = (byte) (height & 0xFF);
            // Bit depth=8, Color type=2 (RGB), Compression=0, Filter=0, Interlace=0
            headerPrefix[24] = 8;
            headerPrefix[25] = 2;
            headerPrefix[26] = 0;
            headerPrefix[27] = 0;
            headerPrefix[28] = 0;
            crc.reset();
            crc.update(headerPrefix, 12, 17);
            int ihdrCrc = (int) crc.getValue();
            headerPrefix[29] = (byte) ((ihdrCrc >>> 24) & 0xFF);
            headerPrefix[30] = (byte) ((ihdrCrc >>> 16) & 0xFF);
            headerPrefix[31] = (byte) ((ihdrCrc >>> 8) & 0xFF);
            headerPrefix[32] = (byte) (ihdrCrc & 0xFF);
        }

        private Deflater acquireDeflater(int targetLevel) {
            if (deflater != null && deflaterLevel != targetLevel) {
                deflater.end();
                deflater = null;
            }
            if (deflater == null) {
                deflater = new Deflater(targetLevel);
                deflaterLevel = targetLevel;
            } else {
                deflater.reset();
            }
            return deflater;
        }

        DirectByteArrayOutputStream encodeRgb(int[] pixels, int width, int height, boolean compact) {
            ensureHeaderPrefix(width, height);

            int stride = 1 + width * 3;
            int rawLen = stride * height;
            if (scanlines == null || scanlines.length < rawLen) {
                scanlines = new byte[rawLen];
            }
            if (outBuf == null) {
                outBuf = new DirectByteArrayOutputStream(Math.max(32768, rawLen / 2));
            } else {
                outBuf.reset();
            }

            byte[] dst = scanlines;
            int dstPos = 0;
            // Lightweight PNG SUB filter (1): turns flat runs & gradients into small deltas,
            // making Deflater both much faster (lower CPU) and dramatically smaller on J2ME screens.
            for (int y = 0; y < height; y++) {
                dst[dstPos++] = 1;
                int rowStart = y * width;
                int rowEnd = rowStart + width;
                int prevR = 0;
                int prevG = 0;
                int prevB = 0;
                for (int idx = rowStart; idx < rowEnd; idx++) {
                    int p = pixels[idx];
                    int r = (p >> 16) & 0xFF;
                    int g = (p >> 8) & 0xFF;
                    int b = p & 0xFF;
                    dst[dstPos++] = (byte) (r - prevR);
                    dst[dstPos++] = (byte) (g - prevG);
                    dst[dstPos++] = (byte) (b - prevB);
                    prevR = r;
                    prevG = g;
                    prevB = b;
                }
            }

            // Write PNG signature + IHDR (33 bytes)
            outBuf.write(headerPrefix, 0, 33);
            // Reserve 4 bytes for IDAT length at offset 33
            int idatLenOffset = outBuf.getCount();
            outBuf.write(0);
            outBuf.write(0);
            outBuf.write(0);
            outBuf.write(0);
            // Write IDAT type (4 bytes)
            outBuf.write(IDAT_TYPE, 0, 4);

            crc.reset();
            crc.update(IDAT_TYPE, 0, 4);

            Deflater def = acquireDeflater(compact ? 5 : Deflater.BEST_SPEED);
            def.setInput(dst, 0, rawLen);
            def.finish();

            int idatDataLen = 0;
            while (!def.finished()) {
                int produced = def.deflate(deflateChunk, 0, deflateChunk.length);
                if (produced > 0) {
                    outBuf.write(deflateChunk, 0, produced);
                    crc.update(deflateChunk, 0, produced);
                    idatDataLen += produced;
                } else if (def.needsInput()) {
                    break;
                }
            }

            // Patch IDAT length
            outBuf.writeIntBEAt(idatLenOffset, idatDataLen);

            // Append IDAT CRC32
            int idatCrc = (int) crc.getValue();
            outBuf.write((idatCrc >>> 24) & 0xFF);
            outBuf.write((idatCrc >>> 16) & 0xFF);
            outBuf.write((idatCrc >>> 8) & 0xFF);
            outBuf.write(idatCrc & 0xFF);

            // Append IEND chunk
            outBuf.write(IEND_CHUNK, 0, IEND_CHUNK.length);
            return outBuf;
        }

        void releaseMemory() {
            scanlines = null;
            outBuf = null;
            if (deflater != null) {
                deflater.end();
                deflater = null;
                deflaterLevel = -1;
            }
        }
    }

    private static class ResizableNoUiDisplayComponent extends NoUiDisplayComponent {
        private J2SEMutableImage displayImage;
        private DisplayRepaintListener repaintListener;

        @Override
        public synchronized void addDisplayRepaintListener(DisplayRepaintListener l) {
            this.repaintListener = l;
        }

        @Override
        public synchronized void removeDisplayRepaintListener(DisplayRepaintListener l) {
            if (this.repaintListener == l) {
                this.repaintListener = null;
            }
        }

        @Override
        public synchronized MutableImage getDisplayImage() {
            return this.displayImage;
        }

        @Override
        public void repaintRequest(int x, int y, int width, int height) {
            MIDletAccess ma = MIDletBridge.getMIDletAccess();
            if (ma == null) return;
            DisplayAccess da = ma.getDisplayAccess();
            if (da == null) return;
            if (da.getCurrent() == null) return;
            Device device = DeviceFactory.getDevice();
            if (device == null) return;

            J2SEDeviceDisplay dd = (J2SEDeviceDisplay) device.getDeviceDisplay();
            int fullW = Math.max(1, dd.getFullWidth());
            int fullH = Math.max(1, dd.getFullHeight());

            J2SEMutableImage img;
            DisplayRepaintListener listener;
            boolean recreated = false;
            synchronized (this) {
                if (this.displayImage == null
                        || this.displayImage.getWidth() != fullW
                        || this.displayImage.getHeight() != fullH) {
                    this.displayImage = new J2SEMutableImage(fullW, fullH);
                    recreated = true;
                }
                img = this.displayImage;
                listener = this.repaintListener;
            }

            int paintX = recreated ? 0 : x;
            int paintY = recreated ? 0 : y;
            int paintW = recreated ? fullW : width;
            int paintH = recreated ? fullH : height;

            Graphics g = img.getImage().getGraphics();
            try {
                if (recreated) {
                    if (dd.isFullScreenMode()) {
                        g.setColor(java.awt.Color.BLACK);
                    } else {
                        g.setColor(new java.awt.Color(dd.getBackgroundColor().getRGB()));
                    }
                    g.fillRect(0, 0, fullW, fullH);
                }
                if (!dd.isFullScreenMode()) {
                    dd.paintControls(g);
                }
                dd.paintDisplayable(g, paintX, paintY, paintW, paintH);
            } finally {
                g.dispose();
            }
            if (listener != null) {
                listener.repaintInvoked(img);
            }
        }
    }

    private static void applyAntialiasingHints(Graphics g) {
        if (g instanceof Graphics2D) {
            Graphics2D g2 = (Graphics2D) g;
            g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
            g2.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
            g2.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
            g2.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
        }
    }

    private static void configureDeviceScreenSize(int width, int height) {
        Device device = DeviceFactory.getDevice();
        if (device == null) {
            return;
        }
        DeviceDisplay rawDisplay = device.getDeviceDisplay();
        if (rawDisplay instanceof J2SEDeviceDisplay) {
            J2SEDeviceDisplay dd = (J2SEDeviceDisplay) rawDisplay;
            dd.setResizable(true);
            dd.setDisplayRectangle(new Rectangle(0, 0, width, height));
            dd.setDisplayPaintable(new Rectangle(0, 27, width, Math.max(1, height - 54)));
        }
        Vector softButtons = device.getSoftButtons();
        if (softButtons != null) {
            for (Enumeration e = softButtons.elements(); e.hasMoreElements(); ) {
                Object obj = e.nextElement();
                if (obj instanceof J2SESoftButton) {
                    J2SESoftButton sb = (J2SESoftButton) obj;
                    Rectangle p = sb.getPaintable();
                    if (p != null) {
                        boolean isLeft = sb.getType() == J2SESoftButton.LEFT;
                        p.x = isLeft ? 2 : (width / 2) + 6;
                        p.y = Math.max(0, height - 23);
                        p.width = Math.max(40, (width / 2) - 8);
                        p.height = 23;
                    }
                }
            }
        }
    }

    private static class WebInputMethod extends J2SEInputMethod {
        public boolean hasActiveTextInput() {
            return this.inputMethodListener != null;
        }

        public void insertDirectText(String text) {
            if (text == null || text.isEmpty() || this.inputMethodListener == null) {
                return;
            }
            synchronized (this) {
                this.lastButton = null;
                this.lastButtonCharIndex = -1;
            }
            this.insertText(text);
        }

        public void deleteBackward() {
            if (this.inputMethodListener != null) {
                String next = null;
                int nextCaret = 0;
                synchronized (this) {
                    this.lastButton = null;
                    this.lastButtonCharIndex = -1;
                    String current = this.inputMethodListener.getText();
                    int caret = this.inputMethodListener.getCaretPosition();
                    if (current != null && caret > 0 && caret <= current.length()) {
                        next = current.substring(0, caret - 1) + current.substring(caret);
                        nextCaret = caret - 1;
                    }
                }
                if (next != null && InputMethod.validate(next, this.inputMethodListener.getConstraints())) {
                    this.inputMethodListener.inputMethodTextChanged(
                            new InputMethodEvent(InputMethodEvent.INPUT_METHOD_TEXT_CHANGED, nextCaret, next));
                    this.inputMethodListener.caretPositionChanged(
                            new InputMethodEvent(InputMethodEvent.CARET_POSITION_CHANGED, nextCaret, next));
                }
                return;
            }
            dispatchRawKey(-8, true);
            dispatchRawKey(-8, false);
        }

        public void deleteForward() {
            if (this.inputMethodListener != null) {
                String next = null;
                int caret = 0;
                synchronized (this) {
                    this.lastButton = null;
                    this.lastButtonCharIndex = -1;
                    String current = this.inputMethodListener.getText();
                    caret = this.inputMethodListener.getCaretPosition();
                    if (current != null && caret >= 0 && caret < current.length()) {
                        next = current.substring(0, caret) + current.substring(caret + 1);
                    }
                }
                if (next != null && InputMethod.validate(next, this.inputMethodListener.getConstraints())) {
                    this.inputMethodListener.inputMethodTextChanged(
                            new InputMethodEvent(InputMethodEvent.INPUT_METHOD_TEXT_CHANGED, caret, next));
                    this.inputMethodListener.caretPositionChanged(
                            new InputMethodEvent(InputMethodEvent.CARET_POSITION_CHANGED, caret, next));
                }
                return;
            }
            dispatchRawKey(-8, true);
            dispatchRawKey(-8, false);
        }
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 1) {
            System.err.println("Usage: MicroEmuWebBridge <jar-or-jad-path> [rms-dir]");
            System.exit(1);
        }

        // Disable ImageIO temp file caching (/tmp/imageio*.tmp) so PNG encoding stays strictly in RAM
        ImageIO.setUseCache(false);

        // Configure HTTP, HTTPS (TLS 1.3/1.2), TCP, and UDP networking
        System.setProperty("java.net.preferIPv4Stack", "true");
        System.setProperty("https.protocols", "TLSv1.3,TLSv1.2");
        System.setProperty("jdk.tls.client.protocols", "TLSv1.3,TLSv1.2");
        System.setProperty("sun.net.client.defaultConnectTimeout", "15000");
        System.setProperty("sun.net.client.defaultReadTimeout", "30000");
        org.microemu.cldc.http.Connection.setAllowNetworkConnection(true);

        final String midletPath = new File(args[0]).getAbsolutePath();
        final String midletUrl = new File(midletPath).toURI().toString();

        // Reserve original stdout strictly for binary frame packets
        final PrintStream rawStdout = System.out;
        System.setOut(System.err);

        final DataOutputStream frameOut = new DataOutputStream(new BufferedOutputStream(rawStdout, 65536));
        final NoUiDisplayComponent displayComponent = new ResizableNoUiDisplayComponent();
        final AtomicBoolean frameDirty = new AtomicBoolean(false);
        final AtomicBoolean streamingEnabled = new AtomicBoolean(
                !"false".equalsIgnoreCase(System.getProperty("microemu.initialStream", "true")));
        final AtomicBoolean encodeHeld = new AtomicBoolean(false);
        final AtomicBoolean compactMode = new AtomicBoolean(false);
        final Object streamLock = new Object();
        final Object imageLock = new Object();
        final int[][] pixelSlots = new int[2][]; // [0] = writePixels, [1] = encodePixels (O(1) swap)
        final int[] frameDims = new int[2];      // [0] = width, [1] = height
        final WebInputMethod webInputMethod = new WebInputMethod();

        EmulatorContext context = new EmulatorContext() {
            private DeviceDisplay deviceDisplay = new J2SEDeviceDisplay(this) {
                @Override
                public void paintControls(Graphics g) {
                    applyAntialiasingHints(g);
                    super.paintControls(g);
                }

                @Override
                public void paintDisplayable(Graphics g, int x, int y, int width, int height) {
                    applyAntialiasingHints(g);
                    super.paintDisplayable(g, x, y, width, height);
                }

                @Override
                public javax.microedition.lcdui.Image createImage(int width, int height) {
                    if (width <= 0 || height <= 0) {
                        throw new IllegalArgumentException();
                    }
                    return new J2SEMutableImage(width, height) {
                        @Override
                        public javax.microedition.lcdui.Graphics getGraphics() {
                            javax.microedition.lcdui.Graphics dg = super.getGraphics();
                            if (dg instanceof J2SEDisplayGraphics) {
                                applyAntialiasingHints(((J2SEDisplayGraphics) dg).getGraphics());
                            }
                            return dg;
                        }
                    };
                }
            };
            private FontManager fontManager = createAntialiasedFontManager();

            private FontManager createAntialiasedFontManager() {
                J2SEFontManager fm = new J2SEFontManager();
                fm.setAntialiasing(true);
                return fm;
            }

            public DisplayComponent getDisplayComponent() {
                return displayComponent;
            }

            public InputMethod getDeviceInputMethod() {
                return webInputMethod;
            }

            public DeviceDisplay getDeviceDisplay() {
                return deviceDisplay;
            }

            public FontManager getDeviceFontManager() {
                return fontManager;
            }

            public InputStream getResourceAsStream(String name) {
                if (MIDletBridge.getCurrentMIDlet() != null) {
                    return MIDletBridge.getCurrentMIDlet().getClass().getResourceAsStream(name);
                }
                return MicroEmuWebBridge.class.getResourceAsStream(name);
            }

            public boolean platformRequest(final String url) {
                System.err.println("platformRequest: " + url);
                return false;
            }
        };

        displayComponent.addDisplayRepaintListener(new DisplayRepaintListener() {
            public void repaintInvoked(MutableImage image) {
                if (!streamingEnabled.get()) {
                    return;
                }
                if (image instanceof J2SEMutableImage) {
                    BufferedImage src = (BufferedImage) ((J2SEMutableImage) image).getImage();
                    int sw = src.getWidth();
                    int sh = src.getHeight();
                    if (sw <= 0 || sh <= 0) {
                        return;
                    }
                    int pixelCount = sw * sh;
                    synchronized (imageLock) {
                        if (pixelSlots[0] == null || pixelSlots[0].length != pixelCount) {
                            pixelSlots[0] = new int[pixelCount];
                        }
                        frameDims[0] = sw;
                        frameDims[1] = sh;
                        int imgType = src.getType();
                        if ((imgType == BufferedImage.TYPE_INT_RGB || imgType == BufferedImage.TYPE_INT_ARGB)
                                && src.getRaster().getDataBuffer() instanceof DataBufferInt) {
                            int[] srcData = ((DataBufferInt) src.getRaster().getDataBuffer()).getData();
                            System.arraycopy(srcData, 0, pixelSlots[0], 0, Math.min(srcData.length, pixelCount));
                        } else {
                            src.getRGB(0, 0, sw, sh, pixelSlots[0], 0, sw);
                        }
                    }
                    if (frameDirty.compareAndSet(false, true)) {
                        synchronized (streamLock) {
                            streamLock.notify();
                        }
                    }
                }
            }
        });

        // Frame pump thread: streams fast reusable PNG frames up to 60 FPS ceiling (demand-driven, low-copy)
        Thread framePump = new Thread(new Runnable() {
            public void run() {
                FastPngEncoder encoder = new FastPngEncoder();
                long lastSentNs = 0L;

                while (true) {
                    try {
                        synchronized (streamLock) {
                            while (!streamingEnabled.get() || encodeHeld.get() || !frameDirty.get()) {
                                if (!streamingEnabled.get()) {
                                    encoder.releaseMemory();
                                    synchronized (imageLock) {
                                        pixelSlots[0] = null;
                                        pixelSlots[1] = null;
                                        frameDims[0] = 0;
                                        frameDims[1] = 0;
                                    }
                                    lastSentNs = 0L;
                                }
                                streamLock.wait();
                            }
                        }

                        long minIntervalNs = compactMode.get() ? 33_000_000L : 16_000_000L;
                        if (lastSentNs != 0L) {
                            long sinceLastNs = System.nanoTime() - lastSentNs;
                            if (sinceLastNs < minIntervalNs) {
                                long waitMs = (minIntervalNs - sinceLastNs) / 1_000_000L;
                                if (waitMs > 0L) {
                                    Thread.sleep(waitMs);
                                }
                            }
                        }

                        if (!streamingEnabled.get() || encodeHeld.get()) {
                            continue;
                        }

                        if (frameDirty.compareAndSet(true, false)) {
                            int[] pixelsToEncode = null;
                            int ew = 0;
                            int eh = 0;
                            synchronized (imageLock) {
                                if (pixelSlots[0] != null && frameDims[0] > 0 && frameDims[1] > 0) {
                                    ew = frameDims[0];
                                    eh = frameDims[1];
                                    int need = ew * eh;
                                    if (pixelSlots[1] == null || pixelSlots[1].length != need) {
                                        pixelSlots[1] = new int[need];
                                    }
                                    // O(1) double-buffer swap (zero pixel copy)
                                    int[] tmp = pixelSlots[1];
                                    pixelSlots[1] = pixelSlots[0];
                                    pixelSlots[0] = tmp;
                                    pixelsToEncode = pixelSlots[1];
                                }
                            }
                            if (pixelsToEncode != null && streamingEnabled.get()) {
                                boolean useCompact = compactMode.get();
                                DirectByteArrayOutputStream encoded = encoder.encodeRgb(
                                        pixelsToEncode, ew, eh, useCompact);
                                int len = encoded.getCount();
                                byte[] buf = encoded.getInternalBuffer();
                                synchronized (frameOut) {
                                    frameOut.writeInt(len);
                                    frameOut.write(buf, 0, len);
                                    frameOut.flush();
                                }
                                lastSentNs = System.nanoTime();
                            }
                        }
                    } catch (InterruptedException ignored) {
                    } catch (Throwable t) {
                        break;
                    }
                }
                encoder.releaseMemory();
            }
        }, "WebFramePump");
        framePump.setDaemon(true);
        framePump.start();

        final AtomicBoolean shuttingDown = new AtomicBoolean(false);
        final AtomicBoolean initialBootComplete = new AtomicBoolean(false);
        final AtomicBoolean relaunching = new AtomicBoolean(false);
        final AtomicLong lastRelaunchAt = new AtomicLong(System.currentTimeMillis());

        Common emulator = new Common(context) {
            @Override
            protected void startLauncher(MIDletContext midletContext) {
                super.startLauncher(midletContext);
                if (shuttingDown.get() || !initialBootComplete.get()) {
                    return;
                }
                if (midletContext != null && midletContext.isLauncher()) {
                    return;
                }
                if (!relaunching.compareAndSet(false, true)) {
                    return;
                }
                final Common self = this;
                Thread relaunchThread = new Thread(new Runnable() {
                    public void run() {
                        try {
                            long now = System.currentTimeMillis();
                            long delay = (now - lastRelaunchAt.get() < 1500L) ? 1000L : 150L;
                            Thread.sleep(delay);
                            if (!shuttingDown.get()) {
                                lastRelaunchAt.set(System.currentTimeMillis());
                                MIDletBridge.setThreadMIDletContext(null);
                                self.initMIDlet(true);
                                displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                            }
                        } catch (Throwable t) {
                            t.printStackTrace(System.err);
                        } finally {
                            relaunching.set(false);
                        }
                    }
                }, "WebAutoRelaunch");
                relaunchThread.setDaemon(true);
                relaunchThread.start();
            }
        };
        FileRecordStoreManager sessionRmsManager = null;
        if (args.length >= 2 && args[1] != null && !args[1].trim().isEmpty()) {
            final File sessionRmsDir = new File(args[1]).getAbsoluteFile();
            if (!sessionRmsDir.exists()) {
                sessionRmsDir.mkdirs();
            }
            sessionRmsManager = new FileRecordStoreManager() {
                @Override
                protected File getSuiteFolder() {
                    return sessionRmsDir;
                }
            };
            emulator.setRecordStoreManager(sessionRmsManager);
        }

        ArrayList params = new ArrayList();
        params.add("--rms");
        params.add(sessionRmsManager != null ? "file" : "memory");
        params.add("--device");
        params.add(LARGE_DEVICE_DESCRIPTOR);
        params.add(midletUrl);

        DeviceEntry largeDevice = new DeviceEntry(
                "Large device",
                null,
                LARGE_DEVICE_DESCRIPTOR,
                true,
                false);

        emulator.initParams(params, largeDevice, J2SEDevice.class);
        configureDeviceScreenSize(screenWidth, screenHeight);
        if (sessionRmsManager != null) {
            sessionRmsManager.init(emulator);
            emulator.setRecordStoreManager(sessionRmsManager);
        }
        emulator.initMIDlet(true);
        initialBootComplete.set(true);

        // Trigger initial repaint
        displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);

        // Read commands from stdin
        BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        String line;
        while ((line = reader.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) {
                continue;
            }
            if (line.equals("QUIT")) {
                break;
            }
            if (line.equals("STREAM:0")) {
                streamingEnabled.set(false);
                encodeHeld.set(false);
                compactMode.set(false);
                frameDirty.set(false);
                synchronized (imageLock) {
                    pixelSlots[0] = null;
                    pixelSlots[1] = null;
                    frameDims[0] = 0;
                    frameDims[1] = 0;
                }
                synchronized (streamLock) {
                    streamLock.notifyAll();
                }
                continue;
            }
            if (line.equals("STREAM:1")) {
                encodeHeld.set(false);
                streamingEnabled.set(true);
                displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                synchronized (streamLock) {
                    streamLock.notifyAll();
                }
                continue;
            }
            if (line.equals("HOLD:1")) {
                encodeHeld.set(true);
                continue;
            }
            if (line.equals("HOLD:0")) {
                encodeHeld.set(false);
                synchronized (streamLock) {
                    streamLock.notifyAll();
                }
                continue;
            }
            if (line.equals("COMPACT:1")) {
                compactMode.set(true);
                continue;
            }
            if (line.equals("COMPACT:0")) {
                compactMode.set(false);
                continue;
            }
            if (line.equals("REPAINT")) {
                encodeHeld.set(false);
                if (streamingEnabled.get()) {
                    displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                    synchronized (streamLock) {
                        streamLock.notifyAll();
                    }
                }
                continue;
            }
            if (line.startsWith("RESIZE:")) {
                String[] parts = line.substring("RESIZE:".length()).split(":");
                if (parts.length == 2) {
                    try {
                        int nextW = clampDimension(Integer.parseInt(parts[0].trim()), screenWidth);
                        int nextH = clampDimension(Integer.parseInt(parts[1].trim()), screenHeight);
                        screenWidth = nextW;
                        screenHeight = nextH;
                        configureDeviceScreenSize(screenWidth, screenHeight);
                        try {
                            MIDletAccess ma = MIDletBridge.getMIDletAccess();
                            if (ma != null && ma.getDisplayAccess() != null) {
                                DisplayAccess da = ma.getDisplayAccess();
                                da.sizeChanged();
                                da.repaint();
                            }
                        } catch (Throwable ignored) {
                        }
                        displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                    } catch (NumberFormatException ignored) {
                    }
                }
                continue;
            }
            if (line.startsWith("KEY_DOWN:")) {
                String btnName = line.substring("KEY_DOWN:".length());
                dispatchButton(btnName, true);
                displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                continue;
            }
            if (line.startsWith("KEY_UP:")) {
                String btnName = line.substring("KEY_UP:".length());
                dispatchButton(btnName, false);
                displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                continue;
            }
            if (line.startsWith("TEXT_B64:")) {
                String decoded = decodeBase64(line.substring("TEXT_B64:".length()));
                if (!decoded.isEmpty()) {
                    if (webInputMethod.hasActiveTextInput()) {
                        webInputMethod.insertDirectText(decoded);
                    } else {
                        for (int i = 0; i < decoded.length(); i++) {
                            int code = (int) decoded.charAt(i);
                            dispatchRawKey(code, true);
                            dispatchRawKey(code, false);
                        }
                    }
                    displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                }
                continue;
            }
            if (line.startsWith("CHAR_DOWN_B64:")) {
                String decoded = decodeBase64(line.substring("CHAR_DOWN_B64:".length()));
                if (!decoded.isEmpty()) {
                    if (webInputMethod.hasActiveTextInput()) {
                        webInputMethod.insertDirectText(decoded);
                    } else {
                        dispatchRawKey((int) decoded.charAt(0), true);
                    }
                    displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                }
                continue;
            }
            if (line.startsWith("CHAR_UP_B64:")) {
                String decoded = decodeBase64(line.substring("CHAR_UP_B64:".length()));
                if (!decoded.isEmpty() && !webInputMethod.hasActiveTextInput()) {
                    dispatchRawKey((int) decoded.charAt(0), false);
                    displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                }
                continue;
            }
            if (line.startsWith("SPECIAL_KEY:")) {
                String key = line.substring("SPECIAL_KEY:".length());
                if ("BACK_SPACE".equals(key)) {
                    webInputMethod.deleteBackward();
                    displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                } else if ("DELETE".equals(key)) {
                    webInputMethod.deleteForward();
                    displayComponent.repaintRequest(0, 0, screenWidth, screenHeight);
                }
                continue;
            }
            if (line.startsWith("PTR_DOWN:")) {
                dispatchPointer(line.substring("PTR_DOWN:".length()), 0);
                continue;
            }
            if (line.startsWith("PTR_UP:")) {
                dispatchPointer(line.substring("PTR_UP:".length()), 1);
                continue;
            }
            if (line.startsWith("PTR_DRAG:")) {
                dispatchPointer(line.substring("PTR_DRAG:".length()), 2);
            }
        }

        shuttingDown.set(true);
        try {
            MIDletAccess ma = MIDletBridge.getMIDletAccess();
            if (ma != null) {
                ma.destroyApp(true);
            }
        } catch (Throwable ignored) {
        }
        System.exit(0);
    }

    private static String decodeBase64(String b64) {
        try {
            byte[] bytes = Base64.getDecoder().decode(b64);
            return new String(bytes, "UTF-8");
        } catch (Throwable t) {
            return "";
        }
    }

    private static void dispatchRawKey(int code, boolean pressed) {
        MIDletAccess ma = MIDletBridge.getMIDletAccess();
        if (ma == null) return;
        DisplayAccess da = ma.getDisplayAccess();
        if (da == null) return;
        if (pressed) da.keyPressed(code);
        else da.keyReleased(code);
    }

    private static void dispatchButton(String name, boolean pressed) {
        Device device = DeviceFactory.getDevice();
        if (device == null) return;
        J2SEInputMethod inputMethod = (J2SEInputMethod) device.getInputMethod();
        ButtonName btnEnum = ButtonName.getButtonName(name);
        J2SEButton button = J2SEDeviceButtonsHelper.getButton(btnEnum);
        if (button == null) {
            try {
                int code = Integer.parseInt(name);
                dispatchRawKey(code, pressed);
            } catch (NumberFormatException ignored) {
            }
            return;
        }
        if (pressed) {
            inputMethod.buttonPressed(button, '\0');
        } else {
            inputMethod.buttonReleased(button, '\0');
        }
    }

    private static void dispatchPointer(String coords, int mode) {
        Device device = DeviceFactory.getDevice();
        if (device == null) return;
        String[] parts = coords.split(":");
        if (parts.length != 2) return;
        try {
            int x = Integer.parseInt(parts[0]);
            int y = Integer.parseInt(parts[1]);
            J2SEInputMethod inputMethod = (J2SEInputMethod) device.getInputMethod();
            J2SEDeviceDisplay dd = (J2SEDeviceDisplay) device.getDeviceDisplay();
            if (!dd.isFullScreenMode()) {
                org.microemu.device.impl.Rectangle pb = dd.getDisplayPaintable();
                x -= pb.x;
                y -= pb.y;
            }
            if (mode == 0) inputMethod.pointerPressed(x, y);
            else if (mode == 1) inputMethod.pointerReleased(x, y);
            else inputMethod.pointerDragged(x, y);
        } catch (Throwable ignored) {
        }
    }
}
