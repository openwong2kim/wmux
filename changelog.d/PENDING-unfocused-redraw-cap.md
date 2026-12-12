### Changed

- **Panes you are not working in redraw at most 20 times a second.** A visible pane that is streaming output while you are not typing in it, pointing at it or selecting in it now shows its new output together with the other such panes, up to 20 times a second, instead of each one redrawing the window on its own. A busy build or several agents side by side cost much less GPU and CPU. The pane you type in, point at or select in keeps updating as it did before, and a pane you click or type into shows what it was holding at once.
