import SwiftUI

/// Settings > About > Open-source licenses: the Swift packages (and what they bundle) in this app and
/// their license texts. Data: OSSLicenses.json, made by scripts/gen-oss-licenses.mjs from
/// Package.resolved (tests/common/oss-licenses.test.ts fails when it is out of date).
struct OSSLicenses: Decodable {
    struct Package: Decodable, Identifiable, Hashable {
        let name: String
        let version: String
        let license: String
        let repository: String?
        let texts: [String]
        let note: String?
        var id: String { "\(name)@\(version)" }
    }

    let packages: [Package]
    let texts: [String: String]

    static func loadBundled() -> OSSLicenses? {
        guard let url = Bundle.main.url(forResource: "OSSLicenses", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(OSSLicenses.self, from: data)
    }
}

struct OSSLicensesView: View {
    private let notices = OSSLicenses.loadBundled()

    var body: some View {
        List {
            if let notices {
                Section {
                    ForEach(notices.packages) { p in
                        NavigationLink {
                            OSSLicenseTextView(package: p, texts: p.texts.compactMap { notices.texts[$0] })
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(p.name).font(.subheadline.weight(.medium)).foregroundColor(Theme.textPrimary)
                                Text("\(p.version) · \(p.license)").font(.caption).foregroundColor(Theme.textMuted)
                            }
                        }
                        .listRowBackground(Theme.bgSurface)
                    }
                } footer: {
                    Text("EdgeCoder is built with these open-source packages.")
                        .foregroundColor(Theme.textMuted)
                }
            } else {
                Text("The license list couldn't be loaded.").foregroundColor(Theme.textMuted)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.bgDeep)
        .navigationTitle("Open-source licenses")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct OSSLicenseTextView: View {
    let package: OSSLicenses.Package
    let texts: [String]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("\(package.version) · \(package.license)")
                    .font(.subheadline)
                    .foregroundColor(Theme.textSecondary)
                if let repo = package.repository {
                    Text(repo).font(.caption.monospaced()).foregroundColor(Theme.textMuted).textSelection(.enabled)
                }
                if let note = package.note {
                    Text(note).font(.caption).foregroundColor(Theme.textMuted)
                }
                ForEach(Array(texts.enumerated()), id: \.offset) { _, text in
                    Text(text)
                        .font(.caption.monospaced())
                        .foregroundColor(Theme.textSecondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(16)
        }
        .background(Theme.bgDeep)
        .navigationTitle(package.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}
