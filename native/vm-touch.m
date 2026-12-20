// vm-touch: a finger on the simulator's screen, for the phone's live preview. Runs inside the
// simulator (`xcrun simctl spawn <udid> vm-touch …`) and posts digitizer events through the HID
// event client vm-hinge uses for the hinge. Private interfaces: a new Xcode may break it, and then
// the picture simply doesn't answer the touch. Positions are shares (0…1) of the display as the
// simulator has it, before any turn: the daemon turns a touch on the upright picture back first.
//
// Which screen: a touch is filed under the touchscreen it came from, and a simulator with two screens
// (the iPhone Duo) has one each. Sent under no touchscreen's name it lands on the main one, the cover
// screen, which is off while the phone is open, and SpringBoard swallows it there. So the daemon
// names the display that is lit (its uniqueId from `devicectl device info displays`) and the finger
// goes down on that display's own touchscreen. Unnamed, or not found: as before, the main screen.
//
//   vm-touch serve                        one event a line on stdin, until it closes:
//                                         d <x> <y>   finger down      m <x> <y>   moved
//                                         u <x> <y>   lifted           (a line it can't read is skipped)
//                                         k <page> <usage> <1|0>   a key down or up, by HID usage:
//                                         page 7 the keyboard's keys, page 12 usage 64 the Home button
//                                         s <display id>   the screen touches go to from here on
//   vm-touch [--display <id>] tap <x> <y> [hold-ms]
//   vm-touch [--display <id>] swipe <x1> <y1> <x2> <y2> <ms>
//   vm-touch screens                      the touchscreens and the display each belongs to
#import <Foundation/Foundation.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;
typedef struct __IOHIDServiceClient *IOHIDServiceClientRef;
typedef double IOHIDFloat;
extern CFArrayRef IOHIDEventSystemClientCopyServices(IOHIDEventSystemClientRef);
extern CFTypeRef IOHIDServiceClientCopyProperty(IOHIDServiceClientRef, CFStringRef);
extern CFTypeRef IOHIDServiceClientGetRegistryID(IOHIDServiceClientRef);
extern IOHIDEventSystemClientRef IOHIDEventSystemClientCreateWithType(CFAllocatorRef, int, CFDictionaryRef);
extern void IOHIDEventSystemClientDispatchEvent(IOHIDEventSystemClientRef, IOHIDEventRef);
extern IOHIDEventRef IOHIDEventCreateDigitizerEvent(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, IOHIDFloat, IOHIDFloat, IOHIDFloat, IOHIDFloat, IOHIDFloat, Boolean, Boolean, uint32_t);
extern IOHIDEventRef IOHIDEventCreateDigitizerFingerEvent(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, IOHIDFloat, IOHIDFloat, IOHIDFloat, IOHIDFloat, IOHIDFloat, Boolean, Boolean, uint32_t);
extern void IOHIDEventAppendEvent(IOHIDEventRef, IOHIDEventRef, uint32_t);
extern void IOHIDEventSetIntegerValue(IOHIDEventRef, uint32_t, long);
extern void IOHIDEventSetSenderID(IOHIDEventRef, uint64_t);
extern IOHIDEventRef IOHIDEventCreateKeyboardEvent(CFAllocatorRef, uint64_t, uint32_t, uint32_t, Boolean, uint32_t);
enum { Range = 1, Touch = 2, Position = 4 };
static IOHIDEventSystemClientRef client;
static const uint64_t nobody = 0x8000000817319372ULL;
/// Whose name a touch goes under: a display's touchscreen once one is named, till then no one's.
static uint64_t sender = nobody;

/// The touchscreens (digitizers with a display), each as [registry id, display id, CoreDevice's own?].
static NSArray<NSArray *> *touchscreens(void) {
    // The client that posts events (type 4) is told of no services; the monitor's kind (1) is.
    IOHIDEventSystemClientRef looker = IOHIDEventSystemClientCreateWithType(NULL, 1, NULL);
    if (!looker) return @[];
    NSArray *services = CFBridgingRelease(IOHIDEventSystemClientCopyServices(looker));
    NSMutableArray *found = [NSMutableArray array];
    for (id service in services) {
        IOHIDServiceClientRef s = (__bridge IOHIDServiceClientRef)service;
        id page = CFBridgingRelease(IOHIDServiceClientCopyProperty(s, CFSTR("PrimaryUsagePage")));
        id usage = CFBridgingRelease(IOHIDServiceClientCopyProperty(s, CFSTR("PrimaryUsage")));
        id display = CFBridgingRelease(IOHIDServiceClientCopyProperty(s, CFSTR("displayUUID")));
        id transport = CFBridgingRelease(IOHIDServiceClientCopyProperty(s, CFSTR("Transport")));
        id registry = (__bridge id)IOHIDServiceClientGetRegistryID(s);
        if (![page isEqual:@13] || ![usage isEqual:@4] || ![display isKindOfClass:NSString.class] || ![registry isKindOfClass:NSNumber.class]) continue;
        [found addObject:@[registry, display, @([transport isEqual:@"CoreDevice"])]];
    }
    CFRelease(looker);
    return found;
}

/// Touches go to this display from here on; NO (and they go where they went) if it has no touchscreen.
static BOOL aim(const char *display) {
    NSString *want = [@(display) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    NSArray *pick = nil;
    // A display can have two; CoreDevice's is the one the simulator's own window touches through.
    for (NSArray *t in touchscreens()) if ([t[1] caseInsensitiveCompare:want] == NSOrderedSame && (!pick || [t[2] boolValue])) pick = t;
    if (!pick) return NO;
    sender = [pick[0] unsignedLongLongValue];
    return YES;
}

static void post(uint32_t mask, double x, double y, BOOL down) {
    uint64_t ts = mach_absolute_time();
    IOHIDEventRef hand = IOHIDEventCreateDigitizerEvent(NULL, ts, 3 /* hand */, 0, 0, mask, 0, 0, 0, 0, 0, 0, down, down, 0);
    IOHIDEventSetIntegerValue(hand, 0xB0019 /* display integrated */, 1);
    IOHIDEventRef finger = IOHIDEventCreateDigitizerFingerEvent(NULL, ts, 1, 2, mask, x, y, 0, down ? 1.0 : 0, 0, down, down, 0);
    IOHIDEventAppendEvent(hand, finger, 0);
    IOHIDEventSetSenderID(hand, sender);
    IOHIDEventSystemClientDispatchEvent(client, hand);
    CFRelease(finger); CFRelease(hand);
}
static void key(uint32_t page, uint32_t usage, BOOL down) {
    IOHIDEventRef event = IOHIDEventCreateKeyboardEvent(NULL, mach_absolute_time(), page, usage, down, 0);
    if (!event) return;
    // A key belongs to the device. Sending it as the active touchscreen makes the
    // simulator ignore Home and hardware typing on a Duo, even when taps work.
    IOHIDEventSetSenderID(event, nobody);
    IOHIDEventSystemClientDispatchEvent(client, event);
    CFRelease(event);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        client = IOHIDEventSystemClientCreateWithType(NULL, 4, NULL);
        if (!client) { fprintf(stderr, "no HID client\n"); return 1; }
        if (argc == 2 && !strcmp(argv[1], "screens")) {
            for (NSArray *t in touchscreens()) printf("0x%llx  %s%s\n", [t[0] unsignedLongLongValue], [t[1] UTF8String], [t[2] boolValue] ? "  CoreDevice" : "");
            return 0;
        }
        if (argc >= 4 && !strcmp(argv[1], "--display")) {
            if (!aim(argv[2])) fprintf(stderr, "vm-touch: no touchscreen for display %s; touching the main screen\n", argv[2]);
            argv += 2; argc -= 2;
        }
        if (argc == 2 && !strcmp(argv[1], "serve")) {
            char line[256]; BOOL down = NO; double lx = 0, ly = 0;
            uint64_t downAt = 0; mach_timebase_info_data_t tb; mach_timebase_info(&tb);
            while (fgets(line, sizeof line, stdin)) {
                char what = 0; double x = 0, y = 0;
                unsigned page = 0, usage = 0, press = 0;
                if (sscanf(line, " k %u %u %u", &page, &usage, &press) == 3) {
                    // Only the keyboard's page and the consumer page (Home, the side button): nothing else is a key.
                    if ((page == 7 && usage >= 4 && usage <= 231) || (page == 12 && (usage == 64 || usage == 48))) { key(page, usage, press != 0); usleep(4000); }
                    continue;
                }
                if (line[0] == 's' && line[1] == ' ') {
                    // Another screen from here on: a finger still down is lifted from the one it is on.
                    if (down) { post(Range | Touch, lx, ly, NO); down = NO; }
                    if (!aim(line + 2)) sender = nobody;
                    continue;
                }
                if (sscanf(line, " %c %lf %lf", &what, &x, &y) != 3 || x < 0 || x > 1 || y < 0 || y > 1) continue;
                if (what == 'd' && !down) { post(Range | Touch, x, y, YES); down = YES; downAt = mach_absolute_time(); }
                else if (what == 'm' && down) post(Position, x, y, YES);
                else if (what == 'u' && down) {
                    // A down and an up read in one gulp (the helper's first touch, a busy pipe) would be
                    // a touch of no length, which nothing answers: a finger stays down a moment.
                    double heldMs = (double)(mach_absolute_time() - downAt) * tb.numer / tb.denom / 1e6;
                    if (heldMs < 80) usleep((useconds_t)((80 - heldMs) * 1000));
                    post(Range | Touch, x, y, NO); down = NO;
                }
                else continue;
                lx = x; ly = y;
            }
            // The pipe closed with the finger down: lift it, or the simulator holds a touch for good.
            if (down) { post(Range | Touch, lx, ly, NO); usleep(30000); }
            return 0;
        }
        if (argc >= 4 && !strcmp(argv[1], "tap")) {
            double x = atof(argv[2]), y = atof(argv[3]);
            int hold = argc >= 5 ? atoi(argv[4]) : 60;
            post(Range | Touch, x, y, YES); usleep(hold * 1000);
            post(Range | Touch, x, y, NO); usleep(30000);
            return 0;
        }
        if (argc == 7 && !strcmp(argv[1], "swipe")) {
            double x1 = atof(argv[2]), y1 = atof(argv[3]), x2 = atof(argv[4]), y2 = atof(argv[5]); int ms = atoi(argv[6]);
            int steps = ms / 16; if (steps < 2) steps = 2;
            post(Range | Touch, x1, y1, YES); usleep(16000);
            for (int i = 1; i <= steps; i++) { double t = (double)i / steps; post(Position, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, YES); usleep(16000); }
            post(Range | Touch, x2, y2, NO); usleep(30000);
            return 0;
        }
        fprintf(stderr, "usage\n"); return 64;
    }
}
