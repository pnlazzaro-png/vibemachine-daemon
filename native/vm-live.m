// vm-live: a live picture of a booted simulator's display, for the phone's preview pane. Runs on the
// Mac (not in the simulator) and needs no Screen Recording permission: it asks CoreSimulator
// (private, /Library/Developer/PrivateFrameworks) for the device's IO ports, takes the display
// port's IOSurface (the surface Xcode's Device Hub draws) and, whenever the simulator has drawn,
// scales it, turns it upright and encodes a JPEG. A still screen sends nothing. Private interfaces,
// every one looked up by name and checked first: a new Xcode may change them, so the daemon treats
// any exit, or no first frame, as "no live picture" and the preview keeps its stills.
//
//   vm-live list <udid>                                   the display ports and what each says
//   vm-live stream <udid> [--port <uuid> | --display <name>] [--fps 15] [--long 1200] [--quality 0.7]
//                         [--frames N] [--seconds S] [--out <dir>] [--stdout] [--turn 0|90|180|270|auto]
//
//   --display <name>  the display by the name `list` and devicectl give it (LCD the Duo's cover screen,
//                 LCD-1 its inner one): the daemon names the one that is lit, since both stay powered
//                 whichever shows and the largest is otherwise taken. An unknown name: the largest.
//   --out <dir>   writes frame-00001.jpg … and prints one line a frame to stderr
//   --stdout      writes each frame as: 4 bytes big-endian length of the JPEG, 8 bytes big-endian
//                 microseconds since the Unix epoch, 1 byte quarter turns clockwise the picture was
//                 turned by to stand upright (a touch on it is turned back by the same), then the JPEG
// Exit codes: 2 CoreSimulator missing, 3 no service context / device set, 4 device not found or not
// booted, 5 no display with a surface, 6 the private interface is not the shape this was built for.
#import <Accelerate/Accelerate.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <ImageIO/ImageIO.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <dlfcn.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <sys/time.h>

#define SEL_(s) NSSelectorFromString(@s)
static id msg(id o, NSString *s) { SEL x = NSSelectorFromString(s); return [o respondsToSelector:x] ? ((id(*)(id, SEL))objc_msgSend)(o, x) : nil; }
static double nowMs(void) { static mach_timebase_info_data_t tb; if (!tb.denom) mach_timebase_info(&tb); return (double)mach_absolute_time() * tb.numer / tb.denom / 1e6; }
static uint64_t epochMicros(void) { struct timeval tv; gettimeofday(&tv, NULL); return (uint64_t)tv.tv_sec * 1000000ULL + tv.tv_usec; }

typedef struct { NSString *uuid; id descriptor; int power; CGSize size; unsigned orientation; NSString *name; BOOL hasSurface; } Port;

static id findDevice(NSString *udid, int *code) {
    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) { fprintf(stderr, "vm-live: CoreSimulator not found: %s\n", dlerror()); *code = 2; return nil; }
    Class Ctx = NSClassFromString(@"SimServiceContext");
    SEL shared = SEL_("sharedServiceContextForDeveloperDir:error:");
    if (!Ctx || ![Ctx respondsToSelector:shared]) { fprintf(stderr, "vm-live: SimServiceContext has changed\n"); *code = 6; return nil; }
    const char *dd = getenv("DEVELOPER_DIR");
    NSString *dev = dd ? @(dd) : @"/Applications/Xcode.app/Contents/Developer";
    NSError *err = nil;
    id ctx = ((id(*)(id, SEL, id, NSError **))objc_msgSend)(Ctx, shared, dev, &err);
    if (!ctx || ![ctx respondsToSelector:SEL_("defaultDeviceSetWithError:")]) { fprintf(stderr, "vm-live: no service context: %s\n", err.description.UTF8String); *code = 3; return nil; }
    id set = ((id(*)(id, SEL, NSError **))objc_msgSend)(ctx, SEL_("defaultDeviceSetWithError:"), &err);
    NSArray *devices = msg(set, @"devices");
    if (!devices) { fprintf(stderr, "vm-live: no device set: %s\n", err.description.UTF8String); *code = 3; return nil; }
    for (id d in devices) {
        if (![[(NSUUID *)msg(d, @"UDID") UUIDString] isEqualToString:udid]) continue;
        NSString *state = [msg(d, @"stateString") description];
        if (![state isEqualToString:@"Booted"]) { fprintf(stderr, "vm-live: device is %s, not Booted\n", state.UTF8String); *code = 4; return nil; }
        return d;
    }
    fprintf(stderr, "vm-live: no device %s\n", udid.UTF8String); *code = 4; return nil;
}

static IOSurfaceRef surfaceOf(id descriptor) {
    if (![descriptor respondsToSelector:SEL_("framebufferSurface")]) return NULL;
    id s = ((id(*)(id, SEL))objc_msgSend)(descriptor, SEL_("framebufferSurface"));
    return s ? (__bridge IOSurfaceRef)s : NULL;
}

static NSArray<NSDictionary *> *displayPorts(id device) {
    id io = msg(device, @"io");
    NSArray *ports = msg(io, @"ioPorts");
    NSMutableArray *out = [NSMutableArray array];
    for (id p in ports) {
        id desc = msg(p, @"descriptor");
        if (!desc || ![desc respondsToSelector:SEL_("registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:")]) continue;
        NSMutableDictionary *d = [NSMutableDictionary dictionary];
        d[@"uuid"] = [(NSUUID *)msg(p, @"uuid") UUIDString] ?: @"?";
        d[@"descriptor"] = desc;
        id props = msg(desc, @"screenProperties");
        if (props) {
            if ([props respondsToSelector:SEL_("powerState")]) d[@"power"] = @(((int(*)(id, SEL))objc_msgSend)(props, SEL_("powerState")));
            if ([props respondsToSelector:SEL_("uiOrientation")]) d[@"orientation"] = @(((unsigned(*)(id, SEL))objc_msgSend)(props, SEL_("uiOrientation")));
            if ([props respondsToSelector:SEL_("pixelSize")]) { CGSize s = ((CGSize(*)(id, SEL))objc_msgSend)(props, SEL_("pixelSize")); d[@"w"] = @(s.width); d[@"h"] = @(s.height); }
            if ([props respondsToSelector:SEL_("screenType")]) d[@"type"] = @(((unsigned long(*)(id, SEL))objc_msgSend)(props, SEL_("screenType")));
            d[@"name"] = [msg(props, @"name") description] ?: @"?";
            id bl = msg(props, @"backlight");
            if (bl) d[@"backlight"] = [bl description];
        }
        IOSurfaceRef s = surfaceOf(desc);
        if (s) { d[@"surface"] = (__bridge id)s; d[@"sw"] = @(IOSurfaceGetWidth(s)); d[@"sh"] = @(IOSurfaceGetHeight(s)); d[@"seed"] = @(IOSurfaceGetSeed(s)); }
        [out addObject:d];
    }
    return out;
}

// Scale the surface so its long side is `longSide`, turn it by `turn` degrees clockwise, encode as JPEG.
static NSData *encode(IOSurfaceRef surface, int longSide, int turn, double quality) {
    if (IOSurfaceGetPixelFormat(surface) != 'BGRA') return nil;
    size_t w = IOSurfaceGetWidth(surface), h = IOSurfaceGetHeight(surface);
    double k = (double)longSide / (double)MAX(w, h); if (k > 1) k = 1;
    size_t dw = (size_t)llround(w * k), dh = (size_t)llround(h * k);
    vImage_Buffer scaled; if (vImageBuffer_Init(&scaled, dh, dw, 32, kvImageNoFlags) != kvImageNoError) return nil;
    IOSurfaceLock(surface, kIOSurfaceLockReadOnly, NULL);
    vImage_Buffer src = { IOSurfaceGetBaseAddress(surface), h, w, IOSurfaceGetBytesPerRow(surface) };
    vImageScale_ARGB8888(&src, &scaled, NULL, kvImageNoFlags);
    IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, NULL);
    vImage_Buffer out = scaled;
    if (turn) {
        BOOL swap = turn == 90 || turn == 270;
        if (vImageBuffer_Init(&out, swap ? dw : dh, swap ? dh : dw, 32, kvImageNoFlags) != kvImageNoError) { free(scaled.data); return nil; }
        Pixel_8888 bg = { 0, 0, 0, 255 };
        // vImage counts quarter turns counterclockwise.
        vImageRotate90_ARGB8888(&scaled, &out, turn == 90 ? kRotate270DegreesCounterClockwise : turn == 180 ? kRotate180DegreesCounterClockwise : kRotate90DegreesCounterClockwise, bg, kvImageNoFlags);
        free(scaled.data);
    }
    static CGColorSpaceRef space; if (!space) space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGDataProviderRef provider = CGDataProviderCreateWithData(NULL, out.data, out.rowBytes * out.height, NULL);
    CGImageRef image = CGImageCreate(out.width, out.height, 8, 32, out.rowBytes, space, kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst, provider, NULL, false, kCGRenderingIntentDefault);
    NSMutableData *jpeg = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)jpeg, CFSTR("public.jpeg"), 1, NULL);
    CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)@{ (__bridge id)kCGImageDestinationLossyCompressionQuality: @(quality) });
    BOOL ok = CGImageDestinationFinalize(dest);
    CFRelease(dest); CGImageRelease(image); CGDataProviderRelease(provider); free(out.data);
    return ok ? jpeg : nil;
}

int main(int argc, char **argv) { @autoreleasepool {
    if (argc < 3) { fprintf(stderr, "usage: vm-live list|stream <udid> …\n"); return 64; }
    int code = 0; id device = findDevice(@(argv[2]), &code); if (!device) return code;
    NSArray<NSDictionary *> *ports = displayPorts(device);
    if (!strcmp(argv[1], "list")) {
        for (NSDictionary *d in ports) printf("%s  %s  power %s  %sx%s  orientation %s  type %s  surface %sx%s seed %s  backlight %s\n", [d[@"uuid"] UTF8String], [d[@"name"] UTF8String], [[d[@"power"] description] UTF8String], [[d[@"w"] description] UTF8String], [[d[@"h"] description] UTF8String], [[d[@"orientation"] description] UTF8String], [[d[@"type"] description] UTF8String], [[d[@"sw"] description] UTF8String] ?: "-", [[d[@"sh"] description] UTF8String] ?: "-", [[d[@"seed"] description] UTF8String] ?: "-", [d[@"backlight"] UTF8String] ?: "-");
        return ports.count ? 0 : 5;
    }
    NSString *want = nil, *wantName = nil, *outDir = nil; double fps = 15, quality = 0.7, seconds = 0; int longSide = 1200, frames = 0, turnArg = -1; BOOL toStdout = NO;
    for (int i = 3; i < argc; i++) {
        NSString *a = @(argv[i]); const char *v = i + 1 < argc ? argv[i + 1] : "";
        if ([a isEqualToString:@"--port"]) { want = @(v); i++; } else if ([a isEqualToString:@"--display"]) { wantName = @(v); i++; } else if ([a isEqualToString:@"--fps"]) { fps = atof(v); i++; }
        else if ([a isEqualToString:@"--long"]) { longSide = atoi(v); i++; } else if ([a isEqualToString:@"--quality"]) { quality = atof(v); i++; }
        else if ([a isEqualToString:@"--frames"]) { frames = atoi(v); i++; } else if ([a isEqualToString:@"--seconds"]) { seconds = atof(v); i++; }
        else if ([a isEqualToString:@"--out"]) { outDir = @(v); i++; } else if ([a isEqualToString:@"--stdout"]) toStdout = YES;
        else if ([a isEqualToString:@"--turn"]) { turnArg = strcmp(v, "auto") ? atoi(v) : -1; i++; }
    }
    // The port asked for (by id, or by name), or the largest one that is on and has a surface.
    NSDictionary *pick = nil;
    if (wantName && !want) for (NSDictionary *d in ports) if (d[@"surface"] && [d[@"name"] isEqualToString:wantName]) { pick = d; break; }
    if (!pick) for (NSDictionary *d in ports) {
        if (!d[@"surface"]) continue;
        if (want) { if ([d[@"uuid"] caseInsensitiveCompare:want] == NSOrderedSame) pick = d; continue; }
        if ([d[@"power"] intValue] != 1) continue;
        if (!pick || [d[@"sw"] doubleValue] * [d[@"sh"] doubleValue] > [pick[@"sw"] doubleValue] * [pick[@"sh"] doubleValue]) pick = d;
    }
    if (!pick) { fprintf(stderr, "vm-live: no display with a surface\n"); return 5; }
    id descriptor = pick[@"descriptor"];
    __block IOSurfaceRef surface = (IOSurfaceRef)CFRetain((__bridge IOSurfaceRef)pick[@"surface"]);
    __block unsigned orientation = [pick[@"orientation"] unsignedIntValue];
    fprintf(stderr, "vm-live: port %s (%s) %zux%zu orientation %u\n", [pick[@"uuid"] UTF8String], [pick[@"name"] UTF8String], IOSurfaceGetWidth(surface), IOSurfaceGetHeight(surface), orientation);
    if (outDir) [[NSFileManager defaultManager] createDirectoryAtPath:outDir withIntermediateDirectories:YES attributes:nil error:nil];

    dispatch_queue_t q = dispatch_queue_create("vm-live", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
    __block uint64_t reported = 0; __block uint32_t lastSeed = 0; __block int sent = 0; __block BOOL first = YES;
    double started = nowMs(); __block double lastReport = 0;
    NSUUID *token = [NSUUID UUID];
    ((void(*)(id, SEL, id, id, id, id, id))objc_msgSend)(descriptor, SEL_("registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:"), token, q,
        ^{ reported++; lastReport = nowMs(); },
        ^(id fb, id masked) {
            fprintf(stderr, "vm-live: surfaces changed\n");
            if (fb) { CFRelease(surface); surface = (IOSurfaceRef)CFRetain((__bridge IOSurfaceRef)fb); first = YES; }
        },
        ^(id props) {
            if ([props respondsToSelector:SEL_("uiOrientation")]) orientation = ((unsigned(*)(id, SEL))objc_msgSend)(props, SEL_("uiOrientation"));
            int power = [props respondsToSelector:SEL_("powerState")] ? ((int(*)(id, SEL))objc_msgSend)(props, SEL_("powerState")) : -1;
            fprintf(stderr, "vm-live: properties changed: orientation %u power %d\n", orientation, power); first = YES;
        });
    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, DISPATCH_TIMER_STRICT, q);   // strict: an ordinary timer here ticked every 200 ms
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, (uint64_t)(NSEC_PER_SEC / fps), NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{ @autoreleasepool {
        double t = nowMs();
        if ((seconds > 0 && t - started > seconds * 1000) || (frames > 0 && sent >= frames)) {
            ((void(*)(id, SEL, id))objc_msgSend)(descriptor, SEL_("unregisterScreenCallbacksWithUUID:"), token);
            struct rusage ru; getrusage(RUSAGE_SELF, &ru);
            double cpu = ru.ru_utime.tv_sec + ru.ru_utime.tv_usec / 1e6 + ru.ru_stime.tv_sec + ru.ru_stime.tv_usec / 1e6;
            fprintf(stderr, "vm-live: %d frames sent in %.1f s; the simulator reported %llu frames; %.2f s of CPU (%.0f%% of one core), peak %ld MB\n", sent, (t - started) / 1000, reported, cpu, cpu / ((t - started) / 1000) * 100, ru.ru_maxrss >> 20);
            exit(0);
        }
        uint32_t seed = IOSurfaceGetSeed(surface);
        if (!first && seed == lastSeed) return;       // nothing drawn since the last frame sent
        first = NO; lastSeed = seed;
        // SimScreenProperties.uiOrientation as seen: 1 portrait, 2 upside down, 3 landscape left, 4 landscape right.
        int turn = turnArg >= 0 ? turnArg : orientation == 3 ? 90 : orientation == 4 ? 270 : orientation == 2 ? 180 : 0;
        NSData *jpeg = encode(surface, longSide, turn, quality);
        if (!jpeg) { fprintf(stderr, "vm-live: could not encode (pixel format changed?)\n"); exit(6); }
        double done = nowMs(); sent++;
        if (outDir) [jpeg writeToFile:[outDir stringByAppendingPathComponent:[NSString stringWithFormat:@"frame-%05d.jpg", sent]] atomically:NO];
        if (toStdout) {
            uint32_t n = htonl((uint32_t)jpeg.length); uint64_t us = htonll(epochMicros());
            uint8_t quarters = (uint8_t)(turn / 90);
            fwrite(&n, 4, 1, stdout); fwrite(&us, 8, 1, stdout); fwrite(&quarters, 1, 1, stdout); fwrite(jpeg.bytes, 1, jpeg.length, stdout); fflush(stdout);
            return;
        }
        fprintf(stderr, "frame %d t %.0f ms  %lu bytes  encode %.1f ms  since the simulator's last report %.1f ms  seed %u  reported %llu\n", sent, done - started, (unsigned long)jpeg.length, done - t, lastReport ? t - lastReport : -1, seed, reported);
    } });
    dispatch_resume(timer);
    dispatch_main();
} }
