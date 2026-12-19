module Fixture
  module Calc
    def self.add(left, right)
      left + right
    end

    def self.clamp(value, limit)
      if value > limit
        limit
      else
        value
      end
    end

    # Deliberate issue for Sonar to find, in code no test covers.
    def self.double(value)
      tripled = value * 3
      value * 2
    end
  end
end
