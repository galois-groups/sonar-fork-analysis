require 'fixture/calc'

RSpec.describe Fixture::Calc do
  it 'adds' do
    expect(described_class.add(2, 3)).to eq(5)
  end

  # Only one branch, so the branch coverage is partial.
  it 'keeps a value below the limit' do
    expect(described_class.clamp(2, 3)).to eq(2)
  end
end
