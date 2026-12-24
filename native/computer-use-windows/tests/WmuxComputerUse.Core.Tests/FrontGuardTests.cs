using WmuxComputerUse.Core;

namespace WmuxComputerUse.Core.Tests;

public class FrontGuardTests
{
    private readonly FrontGuard guard = new();

    private FrontStep Look(FrontKind front, long now, bool press = false) => guard.Look(front, press, now);

    [Fact]
    public void AProgramOfAnAgentIsSentBackEveryTimeWhateverThePersonTypes()
    {
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Persons, 0));
        Assert.Equal(FrontStep.GiveBack, Look(FrontKind.Agents, 20));
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Persons, 40));
        Assert.Equal(FrontStep.GiveBack, Look(FrontKind.Agents, 1000));
    }

    [Fact]
    public void ThePersonsOwnSwitchWinsAndLasts()
    {
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Persons, 0, press: true));
        Assert.Equal(FrontStep.Follow, Look(FrontKind.Agents, FrontGuard.SwitchMs));
        // It is theirs now, so the caller calls it Persons, also after the 300 ms.
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Persons, 5000));
    }

    [Fact]
    public void APressIsTooOldAfterAWhile()
    {
        Look(FrontKind.Persons, 0, press: true);
        Assert.Equal(FrontStep.GiveBack, Look(FrontKind.Agents, FrontGuard.SwitchMs + 1));
    }

    [Fact]
    public void AfterASwitchToAnotherWindowAProgramThatFollowsIsSentBack()
    {
        Look(FrontKind.Persons, 0, press: true);
        Assert.Equal(FrontStep.Follow, Look(FrontKind.Other, 20));
        // Still within the 300 ms, but that press was for the other window.
        Assert.Equal(FrontStep.GiveBack, Look(FrontKind.Agents, 40));
    }

    [Fact]
    public void TheTaskbarOrStartIsAWayToAWindowNotAWindowToReturnTo()
    {
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Switcher, 0));
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Switcher, 5000));
        Assert.Equal(FrontStep.Follow, Look(FrontKind.Agents, 5020));
        Assert.True(FrontGuard.IsSwitcher("Shell_TrayWnd"));
        Assert.False(FrontGuard.IsSwitcher("CabinetWClass"));
    }

    [Fact]
    public void AnotherProgramThatStaysInFrontIsWhereThePersonIs()
    {
        // One they started, or the next window after they closed theirs.
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Other, 0));
        Assert.Equal(FrontStep.Follow, Look(FrontKind.Other, FrontGuard.StaysMs));
    }

    [Fact]
    public void AnotherProgramThatOnlyShowsUpBrieflyIsNot()
    {
        Look(FrontKind.Other, 0);
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Persons, 100));
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.Other, FrontGuard.StaysMs + 100));
        Assert.Equal(FrontStep.GiveBack, Look(FrontKind.Agents, FrontGuard.StaysMs + 120));
    }

    [Fact]
    public void NoWindowInFrontIsGivenAMoment()
    {
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.None, 0));
        Assert.Equal(FrontStep.GiveBack, Look(FrontKind.None, FrontGuard.NoneMs));
        Look(FrontKind.Persons, 100);
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.None, 200, press: true));
        Assert.Equal(FrontStep.Nothing, Look(FrontKind.None, 300));
    }

    [Fact]
    public void ANewWindowIsThePersonsOnlyShortlyAfterTheyCouldHaveOpenedIt()
    {
        Assert.True(FrontGuard.Opened(FrontGuard.OpensMs));
        Assert.False(FrontGuard.Opened(FrontGuard.OpensMs + 1));
    }

    [Theory]
    [InlineData(true, true, true, true, FrontKind.Persons)]
    // Two windows of one program, the person in the one, the agent in the other.
    [InlineData(false, true, true, true, FrontKind.Agents)]
    // A menu or a dialog of the person's program.
    [InlineData(false, false, true, true, FrontKind.Persons)]
    // A new window of the agent's program that its window does not own.
    [InlineData(false, false, false, true, FrontKind.Agents)]
    [InlineData(false, false, false, false, FrontKind.Other)]
    public void WhoseWindowItIs(bool personsWindow, bool agentsWindow, bool personsProcess, bool agentsProcess, FrontKind expected)
    {
        Assert.Equal(expected, FrontGuard.Classify(false, false, personsWindow, agentsWindow, personsProcess, agentsProcess));
        Assert.Equal(FrontKind.Switcher, FrontGuard.Classify(false, true, personsWindow, agentsWindow, personsProcess, agentsProcess));
    }
}
