import SwiftUI

/// The app's main areas (the tabs). The drawer's quick links and the side tab rail use the same list.
enum AppTab: String, CaseIterable, Identifiable {
    case chat
    case bots
    case wallet
    case machines
    case network

    var id: String { rawValue }

    var title: String {
        switch self {
        case .chat: return "Chat"
        case .bots: return "Bits"
        case .wallet: return "Wallet"
        case .machines: return "Machines"
        case .network: return "Network"
        }
    }

    var systemImage: String {
        switch self {
        case .chat: return "bubble.left.and.bubble.right"
        case .bots: return "person.2.wave.2"
        case .wallet: return "wallet.pass"
        case .machines: return "server.rack"
        case .network: return "point.3.connected.trianglepath.dotted"
        }
    }
}

private struct SelectAppTabKey: EnvironmentKey {
    static let defaultValue: (AppTab) -> Void = { _ in }
}

extension EnvironmentValues {
    /// Switches the app to another tab (the drawer's quick links use it).
    var selectAppTab: (AppTab) -> Void {
        get { self[SelectAppTabKey.self] }
        set { self[SelectAppTabKey.self] = newValue }
    }
}

/// Where the tab switcher goes. Most windows keep the system tab bar at the bottom. A window whose
/// system chrome sits in a column on one side (the folded iPhone Duo's outer screen) gets our own
/// rail of round buttons in that column instead of the system's floating pill.
enum TabRailLayout {
    /// The side column's width when the window has one, else nil.
    static func sideColumn(insets: EdgeInsets, verticalSizeClass: UserInterfaceSizeClass?) -> CGFloat? {
        // A landscape phone has insets on both sides and a compact height; that keeps the bottom bar.
        guard verticalSizeClass == .regular else { return nil }
        let wide = max(insets.leading, insets.trailing)
        let narrow = min(insets.leading, insets.trailing)
        guard wide >= 56, narrow < 1 else { return nil }
        return wide
    }
}

/// A column of round tab buttons, evenly spaced; the open tab is ringed and tinted with the accent
/// (solid accent stays for the one "New" button).
struct AppTabRail: View {
    @Binding var selection: AppTab
    var width: CGFloat

    @ScaledMetric(relativeTo: .body) private var spacing: CGFloat = 16

    private var diameter: CGFloat { min(48, max(44, width - 32)) }

    var body: some View {
        // Spacing grows a little with Dynamic Type; capped so the column stays clear of the clock.
        VStack(spacing: min(spacing, 22)) {
            ForEach(AppTab.allCases) { tab in
                let isSelected = tab == selection
                Button {
                    selection = tab
                } label: {
                    Image(systemName: tab.systemImage)
                        .font(.system(size: diameter * 0.36, weight: .semibold))
                        .foregroundColor(isSelected ? Theme.accent : Theme.textSecondary)
                        .frame(width: diameter, height: diameter)
                        .background(Circle().fill(isSelected ? Theme.selection : Theme.bgElevated))
                        .overlay(Circle().stroke(isSelected ? Theme.accent : Theme.borderStrong, lineWidth: isSelected ? 1.5 : 0.5))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier("tabRail.\(tab.rawValue)")
            }
        }
        .frame(width: width)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Tabs")
    }
}
