// Adds a display that no person sees and keeps it for as long as the program that asked lives.
//
//   host <width> <height>     in points; every point is two pixels, as on a Retina screen
//
// It prints the number of the display once the display is in its place, and ends when its input
// closes, so a killed run leaves nothing behind. There is one such display on a Mac at a time: macOS
// lays all of them out anew for a second one, and the windows on the first go across the screens of
// the person. While it has to wait it prints 0 and what for. The display touches the others with one corner,
// so a window dragged to an edge does not get there. The pointer does, pushed into that very corner, and is
// put back at once. When a monitor is plugged in or taken away macOS lays the displays out anew, side by
// side; this one then goes back to a corner.
//
// Each time a display comes or goes macOS also fetches the windows that stand beyond the edge of all of them to
// the main one. A browser without a face keeps its window there. So this display comes and goes only
// while no other program has such a window.
//
// Nothing is drawn on it while every screen of the Mac sleeps: animations stand and no window counts as seen.
// So it does not begin then, ends with a reason of its own when they fall asleep, and keeps them from doing
// that by themselves. It never wakes one.
//
// CGVirtualDisplay is not a public class. Its shape is written down here as the system has it. The two
// functions below are private as well.
#import <AppKit/AppKit.h>
#import <stdatomic.h>
#import <sys/file.h>

@interface CGVirtualDisplayDescriptor : NSObject
@property(retain) dispatch_queue_t queue;
@property(copy) NSString *name;
@property unsigned int maxPixelsWide, maxPixelsHigh, productID, vendorID, serialNum;
@property CGSize sizeInMillimeters;
@end
@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)rate;
@end
@interface CGVirtualDisplaySettings : NSObject
@property unsigned int hiDPI;
@property(copy) NSArray<CGVirtualDisplayMode *> *modes;
@end
@interface CGVirtualDisplay : NSObject
@property(readonly) unsigned int displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

extern int CGSMainConnectionID(void);
/// Whether a window is shown, on whatever desktop. The public list tells it of the desktop in front alone.
extern CGError CGSWindowIsOrderedIn(int connection, CGWindowID window, Boolean *shown);

// macOS may be in the middle of a change of its own, so one refusal is not the end.
enum { OURS = 0x5358, MOST = 16, PATIENCE = 10, SETUP_SECONDS = 20, HIDING_SECONDS = 600, ASLEEP = 3 };

static void fail(NSString *reason) {
  fprintf(stderr, "%s\n", reason.UTF8String);
  exit(1);
}

/// macOS tells of a change of the displays only a program that takes events from it. To the others
/// `CGDisplayBounds` goes on giving the place this program itself has asked for.
static void turn(double seconds) {
  NSDate *end = [NSDate dateWithTimeIntervalSinceNow:seconds];
  NSEvent *event;
  while ((event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:end inMode:NSDefaultRunLoopMode dequeue:YES])) [NSApp sendEvent:event];
}

/// The displays beside `own`, which is 0 before there is one. A display that sleeps keeps its place and its windows.
static int others(CGDirectDisplayID own, CGDirectDisplayID *list) {
  CGDirectDisplayID all[MOST];
  uint32_t count = 0;
  int kept = 0;
  CGGetOnlineDisplayList(MOST, all, &count);
  for (uint32_t index = 0; index < count; index++)
    if (all[index] != own) list[kept++] = all[index];
  return kept;
}

/// Ends the run when every screen sleeps.
static void stayAwake(void) {
  CGDirectDisplayID all[MOST];
  uint32_t count = 0;
  CGGetOnlineDisplayList(MOST, all, &count);
  bool sleeping = count > 0;
  for (uint32_t index = 0; index < count; index++) sleeping = sleeping && CGDisplayIsAsleep(all[index]);
  if (!sleeping) return;
  fprintf(stderr, "The screens of this Mac are asleep, and macOS draws nothing then\n");
  exit(ASLEEP);
}

/// Sharing a corner is allowed, sharing an edge is not.
static bool apart(CGRect a, CGRect b) {
  bool wide = CGRectGetMinX(a) < CGRectGetMaxX(b) && CGRectGetMinX(b) < CGRectGetMaxX(a);
  bool high = CGRectGetMinY(a) < CGRectGetMaxY(b) && CGRectGetMinY(b) < CGRectGetMaxY(a);
  bool besides = CGRectGetMinX(a) == CGRectGetMaxX(b) || CGRectGetMinX(b) == CGRectGetMaxX(a);
  bool stacked = CGRectGetMinY(a) == CGRectGetMaxY(b) || CGRectGetMinY(b) == CGRectGetMaxY(a);
  return !(wide && high) && !(besides && high) && !(stacked && wide);
}

/// A place of this size that touches one of the displays with a corner and none with an edge.
static bool corner(CGSize size, const CGRect *real, int count, CGRect *place) {
  for (int index = 0; index < count; index++) {
    CGRect beside = real[index];
    CGFloat right = CGRectGetMaxX(beside), left = CGRectGetMinX(beside) - size.width;
    CGFloat below = CGRectGetMaxY(beside), above = CGRectGetMinY(beside) - size.height;
    CGPoint corners[] = {{right, below}, {left, below}, {right, above}, {left, above}};
    for (int at = 0; at < 4; at++) {
      CGRect tried = {corners[at], size};
      bool free = true;
      for (int other = 0; other < count; other++) free = free && apart(tried, real[other]);
      if (free) {
        *place = tried;
        return true;
      }
    }
  }
  return false;
}

/// Puts the display into a free corner beside the others, and tells whether it stands there.
static bool stand(CGDirectDisplayID own, CGSize size) {
  CGDirectDisplayID list[MOST];
  CGRect real[MOST], place, now = CGDisplayBounds(own);
  int known = others(own, list);
  bool fits = !CGDisplayMirrorsDisplay(own), touches = false;
  for (int index = 0; index < known; index++) {
    real[index] = CGDisplayBounds(list[index]);
    fits = fits && apart(now, real[index]);
    touches = touches || CGRectIntersectsRect(CGRectInset(now, -1, -1), real[index]);
  }
  if (known == 0 || (fits && touches)) return true;
  if (!corner(size, real, known, &place)) return false;
  CGDisplayConfigRef change;
  CGBeginDisplayConfiguration(&change);
  CGConfigureDisplayMirrorOfDisplay(change, own, kCGNullDirectDisplay);
  CGConfigureDisplayOrigin(change, own, place.origin.x, place.origin.y);
  if (CGCompleteDisplayConfiguration(change, kCGConfigureForAppOnly) != kCGErrorSuccess) return false;
  for (int tries = 0; tries < 25 && !CGRectEqualToRect(CGDisplayBounds(own), place); tries++) turn(0.02);
  return CGRectEqualToRect(CGDisplayBounds(own), place) && !CGDisplayMirrorsDisplay(own);
}

/// Puts the pointer of the person back to the nearest point of a screen they see, when it is on the hidden one.
static void returnPointer(CGDirectDisplayID own) {
  CGEventRef now = CGEventCreate(NULL);
  CGPoint at = CGEventGetLocation(now), back = at;
  CFRelease(now);
  if (!CGRectContainsPoint(CGDisplayBounds(own), at)) return;
  CGDirectDisplayID list[MOST];
  int known = others(own, list);
  CGFloat nearest = CGFLOAT_MAX;
  for (int index = 0; index < known; index++) {
    CGRect screen = CGDisplayBounds(list[index]);
    CGPoint point = {MIN(MAX(at.x, CGRectGetMinX(screen)), CGRectGetMaxX(screen) - 1), MIN(MAX(at.y, CGRectGetMinY(screen)), CGRectGetMaxY(screen) - 1)};
    CGFloat distance = hypot(point.x - at.x, point.y - at.y);
    if (distance < nearest) {
      nearest = distance;
      back = point;
    }
  }
  CGWarpMouseCursorPosition(back);
  // Without this macOS holds the pointer still for a quarter of a second after it was put somewhere.
  CGAssociateMouseAndMouseCursorPosition(true);
}

static void waiting(NSString *reason) {
  printf("0 %s\n", reason.UTF8String);
  fflush(stdout);
}

/// A program that shows a window where no display is, or nil.
static NSString *hiding(void) {
  CGDirectDisplayID list[MOST];
  int known = others(0, list);
  NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID));
  for (NSDictionary *window in windows) {
    CGRect frame;
    NSString *owner = window[(id)kCGWindowOwnerName] ?: @"A program";
    if (!CGRectMakeWithDictionaryRepresentation((CFDictionaryRef)window[(id)kCGWindowBounds], &frame)) continue;
    if ([window[(id)kCGWindowAlpha] doubleValue] <= 0 || CGRectIsEmpty(frame) || [owner isEqual:@"Window Server"]) continue;
    Boolean ordered = false;
    CGSWindowIsOrderedIn(CGSMainConnectionID(), [window[(id)kCGWindowNumber] unsignedIntValue], &ordered);
    if (!ordered) continue;
    bool seen = false;
    for (int index = 0; index < known; index++) seen = seen || CGRectIntersectsRect(CGDisplayBounds(list[index]), frame);
    if (!seen) return [NSString stringWithFormat:@"%@ (process %@)", owner, window[(id)kCGWindowOwnerPID]];
  }
  return nil;
}

/// Waits until a change of the displays brings nothing in front of the person. False: it still would.
static bool nobodyHides(void) {
  NSString *told = nil;
  NSDate *end = [NSDate dateWithTimeIntervalSinceNow:HIDING_SECONDS];
  for (NSString *program; (program = hiding()); turn(0.2)) {
    if (end.timeIntervalSinceNow < 0) return false;
    if (![program isEqual:told]) waiting([NSString stringWithFormat:@"%@ has a window beyond the edge of the screens, and macOS would bring it to the person", program]);
    told = program;
  }
  return true;
}

/// Waits until this is the only hidden screen. The lock goes with the process that has it, however that
/// ends, and its display a moment later.
static void takeTurn(void) {
  char folder[PATH_MAX];
  if (confstr(_CS_DARWIN_USER_TEMP_DIR, folder, sizeof folder) == 0) fail(@"There is no folder for the lock");
  strlcat(folder, "hidden-screen.lock", sizeof folder);
  int lock = open(folder, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
  if (lock < 0) fail(@"The lock of the hidden screen does not open");
  if (flock(lock, LOCK_EX | LOCK_NB) != 0) {
    waiting(@"Another run has the hidden screen");
    while (flock(lock, LOCK_EX) != 0)
      if (errno != EINTR) fail(@"The lock of the hidden screen does not answer");
  }
  for (bool left = false; !left;) {
    CGDirectDisplayID list[MOST];
    int known = others(0, list);
    left = true;
    for (int index = 0; index < known; index++) left = left && CGDisplayVendorNumber(list[index]) != OURS;
    if (!left) turn(0.1);
  }
}

/// `shown` once there is a display to take away, `closed` once the run is over.
static atomic_bool shown, closed;
/// The screens stay on for as long as this is held.
static id awake;

int main(int count, char **arguments) {
  @autoreleasepool {
    // A killed run no longer reads what this one says, and its display still has to go at a good moment.
    signal(SIGPIPE, SIG_IGN);
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    [NSApp finishLaunching];
    CGSize size = count == 3 ? CGSizeMake(atoi(arguments[1]), atoi(arguments[2])) : CGSizeZero;
    if (size.width < 1 || size.height < 1) fail(@"usage: host <width> <height>");
    Class describes = NSClassFromString(@"CGVirtualDisplayDescriptor");
    Class adds = NSClassFromString(@"CGVirtualDisplay");
    if (!describes || !adds) fail(@"This macOS has no virtual displays");

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
      char ignored[64];
      while (read(STDIN_FILENO, ignored, sizeof ignored) > 0) {}
      if (!shown) exit(0);
      closed = true;
    });
    takeTurn();
    stayAwake();
    if (!nobodyHides()) fail(@"Another program keeps a window beyond the edge of the screens");
    stayAwake();
    awake = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityIdleDisplaySleepDisabled reason:@"A program draws on the hidden screen"];
    // From here on nothing takes long. `alarm` ends the process if it does.
    alarm(SETUP_SECONDS);

    CGDirectDisplayID list[MOST];
    CGRect real[MOST];
    CGDirectDisplayID main = CGMainDisplayID();
    int known = others(0, list);
    for (int index = 0; index < known; index++) real[index] = CGDisplayBounds(list[index]);
    CGRect place;
    // Asked before the display is there: with no corner to put it in, it is not added at all.
    if (known == 0) fail(@"There is no screen to stand beside: nobody is logged in here");
    if (!corner(size, real, known, &place)) fail(@"The screens leave no free corner");

    CGVirtualDisplayDescriptor *descriptor = [describes new];
    descriptor.queue = dispatch_get_main_queue();
    descriptor.name = @"Hidden Screen";
    descriptor.maxPixelsWide = size.width * 2;
    descriptor.maxPixelsHigh = size.height * 2;
    descriptor.sizeInMillimeters = CGSizeMake(size.width / 5, size.height / 5);
    descriptor.vendorID = descriptor.productID = OURS;
    // macOS remembers a display by its number, so it is always the same.
    descriptor.serialNum = 1;
    shown = true;
    CGVirtualDisplay *display = [[adds alloc] initWithDescriptor:descriptor];
    CGVirtualDisplaySettings *settings = [NSClassFromString(@"CGVirtualDisplaySettings") new];
    settings.hiDPI = 1;
    settings.modes = @[ [[NSClassFromString(@"CGVirtualDisplayMode") alloc] initWithWidth:size.width height:size.height refreshRate:60] ];
    if (!display || ![display applySettings:settings]) fail(@"macOS refused the hidden screen");

    CGDirectDisplayID own = display.displayID;
    for (int tries = 0; tries < 200 && !CGDisplayIsOnline(own); tries++) turn(0.02);
    // What a person looks at must be exactly what it was.
    int lost = 0;
    while (!stand(own, size)) {
      if (++lost > PATIENCE) fail(@"macOS did not let the hidden screen be placed");
      turn(0.1);
    }
    if (CGMainDisplayID() != main) fail(@"The hidden screen became the main one");
    for (int index = 0; index < known; index++)
      if (!CGRectEqualToRect(CGDisplayBounds(list[index]), real[index])) fail(@"The hidden screen moved another one");

    // Told of every move by the system. The loop below looks as well, ten times a second.
    id moves = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskMouseMoved | NSEventMaskLeftMouseDragged | NSEventMaskRightMouseDragged | NSEventMaskOtherMouseDragged
                                                      handler:^(NSEvent *event) { returnPointer(own); }];
    alarm(0);
    printf("%u\n", own);
    fflush(stdout);
    for (lost = 0; lost <= PATIENCE && !closed; turn(0.1)) {
      returnPointer(own);
      stayAwake();
      lost = stand(own, size) ? 0 : lost + 1;
    }
    [NSEvent removeMonitor:moves];
    if (closed) {
      nobodyHides();
      exit(0);
    }
    fail(@"The screens changed and leave the hidden one no free corner");
  }
}
