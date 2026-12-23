// Loaded into a program that runs on the hidden screen, so that it cannot take the keyboard.
//
// An open menu, a popover and `activate` all ask the window server for the focus through these
// functions of SkyLight. Here nothing is asked: the program works on, and what the person types
// goes on going to the program in front of them.
//
// It also ends the program together with the helper that holds the display. macOS takes the display
// away a third of a second later or more, and would then move the windows to the real screen.
#import <ApplicationServices/ApplicationServices.h>

extern CGError SLPSStealKeyFocus(void);
extern CGError SLPSStealKeyFocusOnConnection(void);
extern CGError SLPSStealKeyFocusReturningID(void);
extern CGError SLPSSetFrontProcess(void);
extern CGError SLPSSetFrontProcessWithOptions(void);
extern CGError _SLPSSetFrontProcessWithOptions(void);
extern CGError SLSSetFrontProcessWithInfo(void);

/// The program looks for this to know that the library is in place.
const int hidden_screen_leaves_focus = 1;

/// A refusal makes AppKit ask again and again, so it hears that it was granted.
static CGError grant(void) { return kCGErrorSuccess; }

static void leave(void) {
  static const char reason[] = "The hidden screen is gone, and the program with it\n";
  write(STDERR_FILENO, reason, sizeof reason - 1);
  _exit(3);
}

__attribute__((constructor)) static void begin(void) {
  // The programs that this one starts are not on the hidden screen.
  unsetenv("DYLD_INSERT_LIBRARIES");
  const char *given = getenv("HIDDEN_SCREEN_HELPER");
  pid_t helper = given ? atoi(given) : 0;
  if (helper <= 0) return;
  // Not on the main queue: a program that is busy there has to leave as well.
  static dispatch_source_t watch;
  watch = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, helper, DISPATCH_PROC_EXIT, dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0));
  dispatch_source_set_event_handler(watch, ^{ leave(); });
  dispatch_resume(watch);
  if (kill(helper, 0) != 0) leave();
}

#define ANSWER(name) \
  __attribute__((used, section("__DATA,__interpose"))) static struct { const void *own, *theirs; } for##name = {grant, name}

ANSWER(SLPSStealKeyFocus);
ANSWER(SLPSStealKeyFocusOnConnection);
ANSWER(SLPSStealKeyFocusReturningID);
ANSWER(SLPSSetFrontProcess);
ANSWER(SLPSSetFrontProcessWithOptions);
ANSWER(_SLPSSetFrontProcessWithOptions);
ANSWER(SLSSetFrontProcessWithInfo);
