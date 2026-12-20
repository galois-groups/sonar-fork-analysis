require 'fixture/calc'

RSpec.describe Fixture::Calc do
  it 'adds' do
    expect(described_class.add(2, 3)).to eq(5)
  end

  # Only one branch, so the line and branch coverage are partial.
  it 'keeps a value below the limit' do
    expect(described_class.clamp(2, 3)).to eq(2)
  end

  it 'doubles' do
    expect(described_class.double(2)).to eq(4)
  end
end
