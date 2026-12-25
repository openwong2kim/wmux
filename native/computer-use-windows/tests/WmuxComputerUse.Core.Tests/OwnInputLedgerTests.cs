using WmuxComputerUse.Core;

namespace WmuxComputerUse.Core.Tests;

public class OwnInputLedgerTests
{
    [Fact]
    public void ThePersonStaysAwayWhileOnlyTheHelperSendsInput()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: false, now: 200_000, lastBefore: 1_000);
        Assert.Equal(199_005u, own.PersonIdle(lastInput: 200_000, now: 200_005));
        own.BeginAction(200_000);
        own.Note(call: true, now: 210_000, lastBefore: 200_000);
        Assert.Equal(209_500u, own.PersonIdle(lastInput: 210_200, now: 210_500));
        own.CallDone(210_500);
        Assert.Equal(219_000u, own.PersonIdle(lastInput: 210_500, now: 220_000));
    }

    [Fact]
    public void ThePersonsInputCountsAlsoWhenOursHidIt()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: false, now: 200_000, lastBefore: 1_000);
        Assert.Equal(100u, own.PersonIdle(lastInput: 201_000, now: 201_100));
        // They pressed at 202_000; our next batch moved the clock past it, and a new action began.
        own.Note(call: false, now: 203_000, lastBefore: 202_000);
        own.BeginAction(203_000);
        Assert.Equal(2_000u, own.PersonIdle(lastInput: 203_000, now: 204_000));
    }

    [Fact]
    public void APersonSeenBetweenOurBatchesIsBack()
    {
        var own = new OwnInputLedger();
        own.Note(call: false, now: 200_000, lastBefore: 1_000);
        own.PersonSeen(200_010);
        own.Note(call: false, now: 200_015, lastBefore: 200_000);
        Assert.Equal(90u, own.PersonIdle(lastInput: 200_015, now: 200_100));
    }

    [Fact]
    public void InputWeeksAfterOursIsThePersons()
    {
        var own = new OwnInputLedger();
        own.Note(call: false, now: 1_000, lastBefore: 100);
        const uint weeks = 1_000 + 2_147_486_000;
        Assert.Equal(0u, own.PersonIdle(lastInput: weeks, now: weeks));
    }

    [Fact]
    public void ABatchTheSystemHandsOnLateIsStillOurs()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: false, now: 200_000, lastBefore: 1_000);
        own.Arrived(200_045);
        Assert.False(own.UserInputSince(1_000, lastInput: 200_040, now: 200_045));
        Assert.True(own.UserInputSince(1_000, lastInput: 200_080, now: 200_080));
    }

    [Fact]
    public void InputNobodyCanTellApartIsThePersons()
    {
        // A new helper: the last input may have been that of the helper before it.
        Assert.Equal(500u, new OwnInputLedger().PersonIdle(lastInput: 200_000, now: 200_500));
        Assert.Equal(0u, new OwnInputLedger().PersonIdle(lastInput: 0, now: 200_500));
    }

    [Fact]
    public void AnOpenCallHidesInputUntilItReturns()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: true, now: 1_100, lastBefore: 1_000);
        // While the call runs, every tick so far is ours.
        Assert.False(own.UserInputSince(1_000, lastInput: 1_500, now: 1_600));
        own.CallDone(1_600);
        // After it returned (plus the slack), a later tick is the user's.
        Assert.True(own.UserInputSince(1_000, lastInput: 1_700, now: 1_800));
    }

    // GLM review: a DoDefaultAction that did not run (UncountSemantic) left
    // the call open, so the user's input during the rest of the ladder read
    // as ours and the front could go back while the user typed.
    [Fact]
    public void ACallThatDidNotRunHidesNothing()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: true, now: 1_100, lastBefore: 1_000);
        own.UndoCall();
        Assert.False(own.ActionSent);
        Assert.True(own.UserInputSince(1_000, lastInput: 1_500, now: 1_600));
    }

    [Fact]
    public void UndoKeepsEarlierInputOfTheSameAction()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: false, now: 1_050, lastBefore: 1_000);
        own.Note(call: true, now: 1_100, lastBefore: 1_050);
        own.UndoCall();
        Assert.True(own.ActionSent);
        // Our SendInput at 1_050 still counts as ours, within the slack.
        Assert.False(own.UserInputSince(1_000, lastInput: 1_050, now: 1_200));
    }

    [Fact]
    public void InputBetweenTwoBatchesOfOneActionIsTheUsers()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: false, now: 1_010, lastBefore: 1_000);
        // The user typed at 1_200; our next batch then moves the clock past it.
        own.Note(call: false, now: 1_300, lastBefore: 1_200);
        Assert.True(own.UserInputSince(1_000, lastInput: 1_300, now: 1_310));
    }

    [Fact]
    public void InputBeforeTheActionIsNeverItsOwn()
    {
        var own = new OwnInputLedger();
        // The user's input at 900, before the action began at 1_000.
        own.BeginAction(1_000);
        own.Note(call: false, now: 1_010, lastBefore: 1_000);
        Assert.False(own.UserInputSince(1_000, lastInput: 1_010, now: 1_020));
    }

    // The watch after posted input: the user typed in their own window while
    // it was still in front, then the target took the front by itself.
    [Fact]
    public void InputUpToAReadingTakenWhileTheUsersWindowWasInFrontDoesNotCount()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        // Typing at 1_040, read at a tick that still saw the user's window in front.
        Assert.True(own.UserInputSince(1_000, lastInput: 1_040, now: 1_060));
        Assert.False(own.UserInputAfterReading(seen: 1_040, lastInput: 1_040, now: 1_120));
        // A click after that reading (on the target, say) is the user's.
        Assert.True(own.UserInputAfterReading(seen: 1_040, lastInput: 1_110, now: 1_120));
    }

    // The no-op key pair the watch sends is ours, and what it remembered of
    // the user's earlier typing does not count against the reading.
    [Fact]
    public void TheWatchsOwnKeyPairIsNotTheUsersInput()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: false, now: 1_200, lastBefore: 1_040);
        Assert.True(own.UserInputSince(1_000, lastInput: 1_200, now: 1_210));
        Assert.False(own.UserInputAfterReading(seen: 1_040, lastInput: 1_200, now: 1_210));
        Assert.True(own.UserInputAfterReading(seen: 1_040, lastInput: 1_260, now: 1_270));
    }

    // The user's input after the reading, hidden by the watch's own key pair
    // right after it: still the user's.
    [Fact]
    public void InputAfterTheReadingHiddenByOurKeyPairStillCounts()
    {
        var own = new OwnInputLedger();
        own.BeginAction(1_000);
        own.Note(call: false, now: 1_200, lastBefore: 1_150);
        Assert.True(own.UserInputAfterReading(seen: 1_040, lastInput: 1_200, now: 1_210));
        // Input up to the reading stays excluded, hidden or not.
        var before = new OwnInputLedger();
        before.BeginAction(1_000);
        before.Note(call: false, now: 1_200, lastBefore: 1_030);
        Assert.False(before.UserInputAfterReading(seen: 1_040, lastInput: 1_200, now: 1_210));
    }
}
